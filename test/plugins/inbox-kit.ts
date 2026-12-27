import type { Database } from "bun:sqlite";
import { HouseInboxes, type InboxOptions } from "../../src/app/house-inboxes";
import { pluginLib } from "../../src/app/plugin-host";
import type { House } from "../../src/core/household";
import type { HouseInbox, InboxItem } from "../../src/core/house-inboxes";
import type { PluginInboxes, PluginSql } from "../../src/core/plugin";
import type { Poller } from "../../src/infra/inbox-pollers";
import type { SqliteStore } from "../../src/infra/sqlite-store";
import { Journal } from "../../src/plugins/inbox/journal";
import { InboxScheduler } from "../../src/plugins/inbox/scheduler";
import { currentName, inboxTools } from "../../src/plugins/inbox/tools";

/*
 * The inboxes' two halves wired in one process for unit tests (P5.6): core's owner side and admission (`HouseInboxes`)
 * and the plugin's loop (`InboxScheduler`, src/plugins/inbox) over core's consumer side, the very object `ctx.inbox`
 * stands on, with no plugin host between (a test of the host's part, of the plugin turned off and on, adoption and the
 * daemon, uses one: inbox-plugin*.test.ts). Its journal reads the database directly (the host's storage guard is the
 * host's tests' to try).
 */

/** The store's database as a plugin's `ctx.storage` reads it, without the host's guard. */
export function rawSql(store: SqliteStore): PluginSql {
  const db = (store as unknown as { db: Database }).db;
  return {
    run: (sql, params = []) => ({ changes: db.run(sql, params as never[]).changes }),
    query: <Row>(sql: string) => {
      const query = db.query(sql);
      return {
        get: (...params: unknown[]) => (query.get(...(params as never[])) ?? null) as Row | null,
        all: (...params: unknown[]) => query.all(...(params as never[])) as Row[],
        run: (...params: unknown[]) => ({ changes: query.run(...(params as never[])).changes }),
      };
    },
    transaction: (fn) => db.transaction(fn)(),
  };
}

/** The plugin's journal over `store`, with a recorder that takes an inbox as household.yaml has it (tests' fixtures). */
export function journalOf(store: SqliteStore) {
  const journal = new Journal(rawSql(store), pluginLib());
  return Object.assign(journal, {
    recordInbox(house: string, inbox: Pick<HouseInbox, "name" | "title" | "channel" | "delivery" | "pets"> & { source: { kind: string } & Record<string, unknown> } & Partial<Omit<HouseInbox, "source">>, item: InboxItem, received = Date.now()) {
      journal.record(house, { name: inbox.name, title: inbox.title, kind: inbox.source.kind, channel: inbox.channel, delivery: inbox.delivery, pets: inbox.pets }, item, received);
    },
  });
}

/** An inbox service as core and the plugin make it together: core's `HouseInboxes`, its checks run by the plugin's loop. */
export type InboxService = HouseInboxes & {
  /** One tick of the plugin's loop (each inbox due checked, at most four at once). */
  tick(): void;
  readonly scheduler: InboxScheduler;
  /** The plugin's journal, when the service keeps one (`history`). */
  readonly journal?: Journal;
  /** The plugin's bots' tools over this service. */
  tools(): ReturnType<typeof inboxTools>;
  /** The name an inbox has today for one a bot knew before a rename (the plugin's tools' reading). */
  currentName(house: string, name: string): string;
};

/**
 * Core's `HouseInboxes` with the plugin's loop as its consumer, in the arguments core's took before inboxes were a
 * plugin: its loop's clock (`now`) and, when `history` is given (anything), the plugin's journal on the same database.
 */
export function inboxesFor(
  store: SqliteStore,
  deliver: ConstructorParameters<typeof HouseInboxes>[1],
  poll?: Poller,
  now: () => number = Date.now,
  history?: unknown,
  key?: Uint8Array,
  incarnations?: ConstructorParameters<typeof HouseInboxes>[4],
  hold?: ConstructorParameters<typeof HouseInboxes>[5],
  options: InboxOptions = {},
): InboxService {
  const holder: { scheduler?: InboxScheduler } = {};
  const service = new HouseInboxes(store, deliver, poll, key, incarnations, hold, { consumer: () => ({ state: "on", checkNow: (house, name) => holder.scheduler!.run(house, name) }), ...options });
  let houses: House[] = [];
  const setHouses = service.setHouses.bind(service);
  service.setHouses = (next, read) => { houses = next; setHouses(next, read); };
  const journal = history ? journalOf(store) : undefined;
  const inbox = service.consumer as unknown as PluginInboxes;
  const scheduler = new InboxScheduler({ inbox, kv: store, ...(journal ? { journal } : {}), bot: (house, pet) => houses.some((each) => each.name === house && each.pets.some((one) => one.name === pet)), now });
  holder.scheduler = scheduler;
  return Object.assign(service, {
    tick: () => scheduler.tick(),
    scheduler,
    ...(journal ? { journal } : {}),
    tools: () => inboxTools({ inbox, journal: journal ?? journalOf(store), kv: store, lib: pluginLib(), now }),
    currentName: (house: string, name: string) => currentName(inbox, store, house, name),
  });
}
