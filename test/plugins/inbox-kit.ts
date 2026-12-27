import type { Database } from "bun:sqlite";
import { HouseInboxes, type InboxOptions } from "../../src/app/house-inboxes";
import { pluginLib } from "../../src/app/plugin-host";
import type { HouseInbox, InboxItem } from "../../src/core/house-inboxes";
import type { PluginInboxes, PluginSql } from "../../src/core/plugin";
import { pollInbox, type Poller } from "../../src/infra/inbox-pollers";
import type { SourceProvider } from "../../src/app/inbox-seam";
import { ownedFetch, OwnedRefused, OwnedRequestError, type OwnedTarget } from "../../src/app/owned-fetch";
import { HouseholdError } from "../../src/core/errors";
import type { PollSource } from "../../src/core/house-inboxes";
import type { OutboundDialer } from "../../src/infra/outbound";
import { describedSources, inboxSources } from "../../src/plugins/inbox/sources";
import { BOT_UPDATES_SOURCE } from "../../src/core/inbox-kinds/telegram";
import { describedMailboxes } from "../../src/plugins/mail/sources";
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

/**
 * The plugin's http family as core's seam calls it (`SourceProvider`s, P5.6), as the plugin host would make them: with
 * `poll` a test's fake for those kinds, that; else the plugin's own readers, their requests through a stand-in for
 * `ctx.net.fetchOwned` that dials, screened and pinned by `dialer`, exactly the targets the seam hands the call (a
 * poll's own inbox's record, a test's draft), so no selection rule of its own; none known: straight to the test's
 * local servers, a 3xx given back.
 */
/** The plugin's own readers of the http family, each poll counted first (`onPoll`): for `inboxesFor`'s `poll`. */
export const countedReal = (onPoll: () => void): Poller => Object.assign(async (...args: Parameters<Poller>) => pollInbox(...args), { real: onPoll });

export function httpProviders(poll?: Poller, dialer?: OutboundDialer): Map<string, SourceProvider> {
  const lib = pluginLib();
  const described = describedSources(lib);
  const fetchVia = (targets: () => readonly OwnedTarget[]) => async (url: string | URL, init: { headers: Record<string, string>; signal: AbortSignal; timeoutMs: number }) => {
    if (!dialer) return await fetch(url, { headers: init.headers, signal: init.signal, redirect: "manual" });
    try { return await ownedFetch(dialer, targets(), url, init); } catch (error) {
      if (init.signal.aborted && !(error instanceof HouseholdError)) throw error;
      const words = error instanceof Error ? error.message : "could not reach an address";
      throw new OwnedRequestError(`plugin Inboxes ${words}`, error instanceof OwnedRefused, words);
    }
  };
  const reader = (kind: string, targets: () => readonly OwnedTarget[]) => inboxSources(fetchVia(targets), lib).find((each) => each.kind === kind)!;
  return new Map(described.map((kind) => {
    const counted = (poll as { real?: () => void } | undefined)?.real;
    const provider: SourceProvider = poll && poll !== pollInbox && !counted
      ? { owner: "inbox", described: kind, poll: (fields, cursor, initial, signal, name, scope) => poll(fields as PollSource, cursor, initial, signal, name, scope), test: (fields, signal, name) => (poll.test ?? poll)(fields as PollSource, undefined, "new", signal, name) }
      : {
        owner: "inbox", described: kind,
        poll: (fields, cursor, initial, signal, name, scope, _get, owned) => { counted?.(); return reader(kind.kind, owned ?? (() => [])).poll(fields, cursor, initial, signal, name, scope); },
        test: (fields, signal, name, _get, draft) => reader(kind.kind, () => draft ?? []).test!(fields, signal, name),
      };
    return [kind.kind, provider] as const;
  }));
}

/**
 * The Telegram plugin's `telegram-bot` kind as core's seam calls it (P5.7), as the plugin host would make it: `poll` (a
 * test's fake for every kind, given) reads it, and `hold` (a test's lock: what core's own hold was before P5.7) is its
 * `lease`, told the inbox core names. One object for the service's life: a lock is kept by the provider's identity.
 */
export function telegramProvider(poll?: Poller, hold?: (source: PollSource, inbox: { house: string; name: string }, signal: AbortSignal, waiting: (holder: string) => void) => Promise<(() => void) | undefined> | null): SourceProvider {
  const read: Poller = poll ?? (async () => ({ items: [] }));
  return {
    owner: "telegram", described: BOT_UPDATES_SOURCE,
    poll: (fields, cursor, initial, signal, name, scope) => read(fields as PollSource, cursor, initial, signal, name, scope),
    test: (fields, signal, name) => (read.test ?? read)(fields as PollSource, undefined, "new", signal, name),
    // No test's lock: one granted at once (a source naming a bot is read under a lock or not at all).
    lease: hold ? (fields, signal, waiting, inbox) => hold(fields as PollSource, inbox ?? { house: "", name: "" }, signal, waiting) : async () => () => {},
  };
}

/**
 * The Mail plugin's `imap` and `pop3` kinds as core's seam calls them (P5.9), as the plugin host would make them: read by
 * `poll` (a test's fake for every kind, given), else nothing new. The plugin's own reader (its program, through
 * `ctx.process`) is the Mail plugin's tests' (test/plugins/mail-*.test.ts).
 */
export function mailProviders(poll?: Poller): Map<string, SourceProvider> {
  const read: Poller = poll && poll !== pollInbox && !(poll as { real?: unknown }).real ? poll : async () => ({ items: [] });
  return new Map(describedMailboxes(pluginLib()).map((described) => [described.kind, {
    owner: "mail", described,
    poll: (fields, cursor, initial, signal, name, scope) => read(fields as PollSource, cursor, initial, signal, name, scope),
    test: (fields, signal, name) => (read.test ?? read)(fields as PollSource, undefined, "new", signal, name),
  } satisfies SourceProvider] as const));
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
  const holder: { scheduler?: InboxScheduler; service?: HouseInboxes } = {};
  // The plugin's kinds as the host would hand them to core's seam, beside any the test gives itself.
  const dialer = (options.destinations as unknown as { deps?: { dialer?: OutboundDialer } } | undefined)?.deps?.dialer;
  const http = httpProviders(poll, dialer);
  const given = options.plugins;
  // Telegram's kind, the Telegram plugin's since P5.7: read by the test's `poll`, its lock the test's `hold`.
  const telegram = telegramProvider(poll && poll !== pollInbox && !(poll as { real?: unknown }).real ? poll : undefined, hold);
  // Mailboxes, the Mail plugin's since P5.9: read by the test's `poll`.
  const mail = mailProviders(poll);
  const service = new HouseInboxes(store, deliver, poll, key, incarnations, undefined, {
    consumer: () => ({ state: "on", checkNow: (house, name) => holder.scheduler!.run(house, name) }),
    ...options,
    plugins: () => new Map([...http, ["telegram-bot", telegram] as const, ...mail, ...(given?.() ?? [])]),
  });
  holder.service = service;
  const journal = history ? journalOf(store) : undefined;
  const inbox = service.consumer as unknown as PluginInboxes;
  const scheduler = new InboxScheduler({ inbox, kv: store, ...(journal ? { journal } : {}), now });
  holder.scheduler = scheduler;
  return Object.assign(service, {
    tick: () => scheduler.tick(),
    scheduler,
    ...(journal ? { journal } : {}),
    tools: () => inboxTools({ inbox, journal: journal ?? journalOf(store), kv: store, lib: pluginLib(), now }),
    currentName: (house: string, name: string) => currentName(inbox, store, house, name),
  });
}
