import type { InboxItem, PluginLib, PluginSql } from "../../plugin-api/index.ts";

/*
 * The inbox events' journal (`inbox_events`, its audience `inbox_event_pets`, its search index `inbox_event_search`), the
 * tables Household kept it in before inboxes were a plugin, adopted in place (granted by Household's registry), reached
 * only through `ctx.storage`. Immutable: an event is recorded once, with its audience then (the subscribers Household
 * admitted: `ctx.inbox.audience`); a replay grants nothing to a bot subscribed since. Read by a bot for itself only: what
 * it was an audience of in its own workspace (the honest-plugin line, p5-design.md §4.3, T24). A deleted bot's audience
 * rows go with its deletion, Household's (`SqliteStore.forgetBot`), so a bot made again under its name reads nothing of
 * its predecessor's.
 */

type Row = { id: number; inbox: string; inbox_title: string; source: string; channel: string; delivery: string; title: string; text: string; metadata: string; url: string | null; received: number; occurred: number | null };

/** What an event is recorded with of its inbox: its id, title, kind, channel, delivery, and its audience then. */
export interface JournalInbox {
  name: string;
  title: string;
  kind: string;
  channel: string;
  delivery: "announce" | "silent";
  pets: readonly string[];
}

/** A bot's history query, as its tools take it (and as Household took it before). */
export function historyQuery(z: PluginLib["z"]) {
  return z.strictObject({
    inbox: z.string().min(1).max(48).optional(),
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
    time: z.enum(["received", "occurred"]).default("received"),
    before: z.number().int().positive().safe().optional(),
    limit: z.number().int().min(1).max(50).default(10),
    query: z.string().trim().min(1).max(200).optional(),
  }).refine(v => !v.since || !v.until || Date.parse(v.since) < Date.parse(v.until), "since must be before until");
}

export class Journal {
  private readonly query: ReturnType<typeof historyQuery>;

  constructor(private readonly db: PluginSql, private readonly lib: Pick<PluginLib, "z" | "userError">) {
    this.query = historyQuery(lib.z);
  }

  /** Records `item` of `inbox` once (by its id), with its audience then; a replay of it changes nothing. */
  record(house: string, inbox: JournalInbox, item: InboxItem, received: number): void {
    this.db.transaction(() => {
      const row = this.db.query<{ id: number }>(`INSERT INTO inbox_events
        (house,inbox,event_id,inbox_title,source,channel,delivery,title,text,metadata,url,received,occurred)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(house,inbox,event_id) DO NOTHING RETURNING id`).get(
          house, inbox.name, item.id, inbox.title, inbox.kind, inbox.channel, inbox.delivery, item.title, item.text, JSON.stringify(item.metadata ?? {}), item.url ?? null, received, item.occurredAt ? Date.parse(item.occurredAt) : null);
      // Replays must not grant old events to newly subscribed bots.
      if (row) for (const pet of inbox.pets) this.db.run("INSERT INTO inbox_event_pets(event,pet) VALUES(?,?)", [row.id, pet]);
    });
  }

  /** The archives `pet` of `house` can read: each inbox it was an audience of, with how many events and the last one's time. */
  list(house: string, pet: string): { inbox: string; events: number; lastReceived: string }[] {
    return this.db.query<{ inbox: string; events: number; lastReceived: string }>(`SELECT inbox,count(*) AS events,
      strftime('%Y-%m-%dT%H:%M:%fZ',max(received)/1000.0,'unixepoch') AS lastReceived FROM inbox_events e
      WHERE house=? AND EXISTS(SELECT 1 FROM inbox_event_pets p WHERE p.event=e.id AND p.pet=?) GROUP BY inbox ORDER BY inbox`).all(house, pet);
  }

  /** `pet` of `house`'s events, newest first, by the query (`historyQuery`): only those it was an audience of in its own workspace. */
  find(house: string, pet: string, input: unknown) {
    const parsed = this.query.safeParse(input);
    if (!parsed.success) throw this.lib.userError("Invalid inbox history query. Use ISO timestamps, since < until, positive before, and limit 1–50.");
    const q = parsed.data;
    const terms = q.query?.match(/[\p{L}\p{N}_]+/gu) ?? [];
    if (q.query && !terms.length) return { events: [] };
    const clauses = ["e.house=?", "EXISTS(SELECT 1 FROM inbox_event_pets p WHERE p.event=e.id AND p.pet=?)"];
    const params: unknown[] = [house, pet];
    if (q.inbox) { clauses.push("e.inbox=?"); params.push(q.inbox); }
    if (q.before) { clauses.push("e.id<?"); params.push(q.before); }
    const time = q.time === "received" ? "e.received" : "coalesce(e.occurred,e.received)";
    if (q.since) { clauses.push(`${time}>=?`); params.push(Date.parse(q.since)); }
    if (q.until) { clauses.push(`${time}<?`); params.push(Date.parse(q.until)); }
    if (terms.length) { clauses.push("e.id IN(SELECT rowid FROM inbox_event_search WHERE inbox_event_search MATCH ?)"); params.push(terms.map(t => `"${t}"*`).join(" AND ")); }
    const rows = this.db.query<Row>(`SELECT e.* FROM inbox_events e WHERE ${clauses.join(" AND ")} ORDER BY e.id DESC LIMIT ?`).all(...params, q.limit + 1);
    const events = [];
    let size = 0;
    for (const row of rows.slice(0, q.limit)) {
      const event = { id: row.id, inbox: row.inbox, inboxTitle: row.inbox_title, source: row.source, delivery: row.delivery, title: row.title, text: row.text, metadata: JSON.parse(row.metadata) as unknown, ...(row.url ? { url: row.url } : {}), receivedAt: new Date(row.received).toISOString(), occurredAt: row.occurred === null ? null : new Date(row.occurred).toISOString() };
      size += JSON.stringify(event).length;
      if (events.length && size > 64000) break;
      events.push(event);
    }
    return { events, ...(rows.length > events.length ? { next: events.at(-1)!.id } : {}) };
  }
}
