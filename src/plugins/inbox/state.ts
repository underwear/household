import type { InboxItem, PluginKv } from "../../plugin-api/index.ts";

/*
 * An inbox's polling state, as Household kept it before inboxes were a plugin (`house.inboxes.v1.<house>/<name>`, JSON,
 * byte for byte the same shape): read here through `ctx.kv` (the registry's legacy prefix), written only through
 * `ctx.inbox.save`, which Household binds to the inbox's incarnation and its source's fingerprint.
 */

/** An event waiting to be posted and delivered: its subscribers then, and the mode it was received under. */
export interface PendingEvent {
  item: InboxItem;
  channel: string;
  pets: string[];
  delivery?: "announce" | "silent";
  receivedAt?: string;
  posted?: boolean;
  delivered: string[];
}

export interface InboxState {
  fingerprint: string;
  initialized: boolean;
  cursor?: string;
  seen: string[];
  pending: PendingEvent[];
  recent: { id: string; title: string; at: string; status: "queued" | "delivered" }[];
  lastCheck?: string;
  lastSuccess?: string;
  nextCheck: number;
  error?: string;
  failures: number;
  problemSince?: string;
  incident?: string;
  notifications?: PendingEvent[];
}

/** Where an inbox's state is kept (the registry's legacy prefix `house.inboxes.v1.`). */
export const stateKey = (house: string, name: string) => `house.inboxes.v1.${house}/${name}`;

/** A state that starts over (a new source, or none kept): nothing seen, nothing waiting. */
export const empty = (fingerprint: string): InboxState => ({ fingerprint, initialized: false, seen: [], pending: [], recent: [], nextCheck: 0, failures: 0 });

/** The inbox's kept state if it is of `fingerprint` (core's, of its source now), else a new one: a source changed starts over. */
export function readState(kv: Pick<PluginKv, "get">, house: string, name: string, fingerprint: string): InboxState {
  const raw = kv.get(stateKey(house, name));
  // Unreadable: refused as before (thrown), never taken for none and written over.
  const saved = raw ? JSON.parse(raw) as InboxState : undefined;
  return saved?.fingerprint === fingerprint ? saved : empty(fingerprint);
}

/**
 * An event as it is handed to Household's post and delivery: its id one word (Household's refs take no colon). A notice
 * kept from before inboxes were a plugin has the id `poller-status:<incident>:<status>`: handed on as
 * `poller-status.<incident>.<status>`, as new notices are made, the kept state left as it is (P5.6, open item 4).
 */
export const wireItem = (item: InboxItem): InboxItem => (item.id.includes(":") ? { ...item, id: item.id.replaceAll(":", ".") } : item);
