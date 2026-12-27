import type { Contributions, Described, FeatureSpec, PluginContext, PluginLib, PluginMigration } from "../../plugin-api/index.ts";
import { Journal } from "./journal.ts";
import { INBOX_PROMPT } from "./prompt.ts";
import { inboxRoutes } from "./routes.ts";
import { InboxScheduler } from "./scheduler.ts";
import { describedSources, inboxSources } from "./sources.ts";
import { inboxTools } from "./tools.ts";

/*
 * Inboxes, a bundled plugin (p5-design.md §4.3): Household checks the sources the owner set up and brings each new event
 * to the bots they subscribe. It is the inboxes' one consumer (registry grant `inbox-delivery`, `ctx.inbox`): its poll
 * loop, each inbox's polling state, the events' journal, the bots' tools (`inbox_*`, bots only) and their section of the
 * instructions, gated by the workspace switch household.yaml has always had (`inboxes`). What carries a decision is
 * Household's: the inboxes' settings and the owner's API to them, each source's read (masked) and address (screened),
 * whether a check may run and for which incarnation of the inbox, the audience, the sender and the frame of what bots
 * get. It also reads the http family of sources (feeds, health checks, JSON watchers, the HTTP contract, Grafana,
 * Datadog: sources.ts), each request to the address the owner typed, screened by Household. Its data is what Household
 * kept before this was a plugin, granted by Household's registry (`LEGACY_GRANTS`).
 */

/**
 * Its data's history (owner `inbox`), append only. Step 1 adopts the tables Household's own history made (and makes them,
 * empty, on a fresh database: the same statements), with their indexes and the triggers that keep the search index, every
 * row as it was.
 */
export const migrations: readonly PluginMigration[] = [
  `CREATE TABLE IF NOT EXISTS inbox_events (
    id INTEGER PRIMARY KEY, house TEXT NOT NULL, inbox TEXT NOT NULL, event_id TEXT NOT NULL,
    inbox_title TEXT NOT NULL, source TEXT NOT NULL, channel TEXT NOT NULL, delivery TEXT NOT NULL,
    title TEXT NOT NULL, text TEXT NOT NULL, metadata TEXT NOT NULL, url TEXT,
    received INTEGER NOT NULL, occurred INTEGER, UNIQUE(house,inbox,event_id));
  CREATE INDEX IF NOT EXISTS inbox_events_received ON inbox_events(house,received,id);
  CREATE INDEX IF NOT EXISTS inbox_events_occurred ON inbox_events(house,occurred,id);
  CREATE INDEX IF NOT EXISTS inbox_events_source ON inbox_events(house,inbox,id);
  CREATE TABLE IF NOT EXISTS inbox_event_pets (event INTEGER NOT NULL REFERENCES inbox_events(id), pet TEXT NOT NULL, PRIMARY KEY(event,pet));
  CREATE INDEX IF NOT EXISTS inbox_event_pet ON inbox_event_pets(pet,event);
  CREATE VIRTUAL TABLE IF NOT EXISTS inbox_event_search USING fts5(title,text,metadata,content='inbox_events',content_rowid='id',tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER IF NOT EXISTS inbox_event_insert AFTER INSERT ON inbox_events BEGIN
    INSERT INTO inbox_event_search(rowid,title,text,metadata) VALUES(new.id,new.title,new.text,new.metadata);
  END;
  CREATE TRIGGER IF NOT EXISTS inbox_event_delete AFTER DELETE ON inbox_events BEGIN
    INSERT INTO inbox_event_search(inbox_event_search,rowid,title,text,metadata) VALUES('delete',old.id,old.title,old.text,old.metadata);
    DELETE FROM inbox_event_pets WHERE event=old.id;
  END;`,
];

/** The workspace switch household.yaml has always had for inboxes, which Household's registry keeps for this plugin. */
export const INBOXES_SWITCH: FeatureSpec = {
  name: "inboxes",
  label: "Inboxes",
  description: "Household watches mail, feeds, alerts and other sources, and brings new events to the bots you subscribe. Off stops checking; settings and undelivered events wait.",
  default: false,
};

/** Its switch, and the http family of source kinds it reads (their fields, credentials, destination and identity). */
export function describe(lib: PluginLib): Described {
  return { features: [{ ...INBOXES_SWITCH }], inboxSources: describedSources(lib) };
}

/** What the tests give it instead of the wall clock and a timer of each second (none in Household itself). */
export interface InboxClock {
  now(): number;
  /** Starts the loop's ticks: `tick` each second until the activation ends. */
  every?(tick: () => void): void;
  /** Hears the loop as it starts, to tick it by hand. */
  started?(scheduler: InboxScheduler): void;
}

export function activate(ctx: PluginContext): Contributions {
  return activateWith(ctx);
}

/** `activate`, its clock and its timer given (a test's), else the wall clock and `ctx.timers`. */
export function activateWith(ctx: PluginContext, clock: InboxClock = { now: () => Date.now() }): Contributions {
  const { storage, kv, inbox } = ctx;
  const fetchOwned = ctx.net?.fetchOwned;
  if (!storage || !kv) throw ctx.lib.userError("it has no storage: Household gives it no database");
  if (!inbox) throw ctx.lib.userError("Household gives it no inboxes to check");
  if (!fetchOwned) throw ctx.lib.userError("Household gives it no requests to the addresses entered for inboxes");
  const journal = new Journal(storage, ctx.lib);
  const scheduler = new InboxScheduler({ inbox, kv, journal, bot: (house, pet) => ctx.houses.bot(house, pet) !== undefined, now: () => clock.now() });
  const tick = () => {
    try { scheduler.tick(); } catch (error) { ctx.log.error(`inboxes: ${error instanceof Error ? error.message : String(error)}`); }
  };
  if (clock.every) clock.every(tick);
  else ctx.timers.interval(tick, 1000);
  clock.started?.(scheduler);
  return {
    tools: { tools: () => inboxTools({ inbox, journal, kv, lib: ctx.lib, now: () => clock.now() }) },
    prompt: { ...INBOX_PROMPT },
    routes: inboxRoutes(scheduler, inbox, ctx.lib),
    // The owner's "Check now" (Household's path and answer): one check of the inbox now, its refusal in Household's words.
    inboxes: { checkNow: (house, name) => scheduler.run(house, name) },
    // The http family's reads, each request to the address the owner typed, screened and pinned by Household.
    inboxSources: inboxSources((url, init) => fetchOwned(url, init), ctx.lib),
  };
}
