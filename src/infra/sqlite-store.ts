import { InboxEventStore } from "./inbox-event-store";
import { SqliteAgentRecords, type AgentRecordStore } from "./agent-record-store";
import { SqliteApprovalStore, type ApprovalStore } from "./approval-store";
import { IncarnationStore } from "./incarnation-store";
import type { AgentEvent } from "../core/agent-events";
import { WhatsAppStore } from "./whatsapp/store";
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import type { Attachment } from "../core/attachment";
import type { External, MessageRef, SenderRef } from "../core/channel";
import { parsePlaceKey } from "../core/channels";
import type { Header } from "../core/header";
import { makeId, parseId } from "../core/ids";
import { changedLook, type ChannelFacts, type ChatRecord, type ChatSender, type Message, type MessageDraft, type MessageStatus, type PostLook } from "../core/message";
import { coreMigrations, factsColumn, floorKey, migrate, mint } from "./sqlite-schema";
import { MigrationRegistry, type OwnerProblem } from "./migration-registry";
import { pluginHostMigrations, SqlitePluginRecords } from "./plugin-store";
import { forgetLegacyBotRows, hasLegacyBotRows, legacyBotNames, type LegacyBotRows } from "./legacy-bot-rows";
import { connectorHostMigrations, SqliteConnectorBindingStore } from "./connector-binding-store";
import { SqliteSourceHouseStore, sourceHostMigrations } from "./source-house-store";
import { inboxHostMigrations, inboxHostReadable } from "./inbox-host-store";
import { SqlitePluginStorage } from "./plugin-sql";
import { MessageStatusListeners } from "./message-status";
import { TurnTargetStore } from "./turn-targets";
import { AfterCommit } from "./after-commit";
import { ScheduledTurns } from "./scheduled-turns";
import { HouseholdError } from "../core/errors";

export { SCHEMA_VERSION } from "./sqlite-schema";

/** Messages to pets and their statuses; Delivery is its only user. */
export interface MessageStore {
  /** What a bot's agent did with scheduled turns `ids` (`ScheduledTurns.agentEvent`): told to their origin's owner. */
  turnEvent?(ids: number[], event: AgentEvent): void;
  /** A new message, `received` unless said otherwise (a rejected one is kept as `rejected`). */
  add(house: string, pet: string, draft: MessageDraft, status?: MessageStatus): Message;
  /**
   * Sets a message's status; with `expected`, only while it still has that one (a bot's deletion failing its queue
   * meanwhile wins over a late outcome). Whether it was set. A change is heard by its origin's status listeners, in
   * its transaction.
   */
  setStatus(id: number, status: MessageStatus, expected?: MessageStatus): boolean;
  setText(id: number, text: string): void;
  /** The message's files, as Household has fetched them now. */
  setAttachments(id: number, attachments: Attachment[]): void;
  /**
   * The newest message of the house that is `ref` or an edit of it, with the pet it went to. `channel` (a channel's
   * key): only a message written in one of that channel's places (refs are the channel's own: another channel may
   * mint the same); left out, only a message in no channel's place (none: a cron's, a helper's task, a reaction on
   * nothing known).
   */
  byRef(house: string, ref: MessageRef, channel?: string): (Message & { pet: string }) | undefined;
  /** A pet's messages not answered or failed yet, oldest first. */
  unfinished(house: string, pet: string): Message[];
  /** The ids of a pet's messages the security system refused after message `after`, oldest first. */
  rejectedAfter(house: string, pet: string, after: number): number[];
}

/**
 * What a deleted bot leaves in the database, removed whole in one transaction (`forgetBot`) so that a bot made later
 * under its name inherits none of it (`BOT_TABLES` says how, table by table; its memory is a bots' data hook's, as a
 * plugin's data is: app/bot-data.ts). The workspace's chat records stay
 * (`BOT_TABLES_KEPT`: other bots' journals and the owner's chat hold them).
 */
export interface BotRecords {
  /** `incarnation`: the deleted one, when the deletion names it (what of the records is bound to one: its turn targets). */
  forgetBot(house: string, pet: string, incarnation?: string): void;
  hasBotRecords(house: string, pet: string): boolean;
  /** The names of the workspace that have something of a bot's in the records (`hasBotRecords`). */
  botsWithRecords(house: string): string[];
}

/** Every table that holds a bot's rows, by its name or by reference to them, and what a bot's deletion does with them. */
export const BOT_TABLES: Readonly<Record<string, string>> = {
  messages: "its queue: those not answered or failed yet fail (never delivered to anyone); the rest stay as the workspace's record",
  cron_jobs: "its scheduled tasks: plugin Scheduled tasks' (src/plugins/cron), legacy rows an older Household reads by name (`LegacyGrant.botRows`): deleted by `forgetBot` at once, the plugin on or off; never left pending",
  cron_runs: "its scheduled tasks' runs: deleted with them",
  cron_events: "its scheduled tasks' events: deleted with them",
  pet_memory: "its memory: plugin Memory's, deleted by its bots' data hook (src/plugins/memory) after `forgetBot`, its search index following; left pending for it while it is off",
  pet_memory_history: "its memory's history: deleted with it, by the same hook",
  chat_journal: "its journal, what its history tools read: deleted",
  inbox_event_pets: "the inbox events it was an audience of: no longer its (the events stay the workspace's)",
  turn_events_kept: "what agents did with scheduled turns while no plugin listened for their origin (by message): its messages' deleted",
  turn_targets: "which bot plugins' scheduled turns are for (owner plugin-host, written by core alone): deleted, so a bot made again under its name never matches an old target; the start sweeps those of incarnations no longer live",
};
/** Tables with a column that names a bot or its place, that a bot's deletion keeps, and why. */
export const BOT_TABLES_KEPT: Readonly<Record<string, string>> = {
  chat_messages: "the workspace's chat as the people saw it: who a message was to, and where; no bot reads it but through its journal",
  home_owners: "whose each home is, by incarnation: a deletion releases its own as it moves them; another's stays",
  incarnations: "the lives of names: a deletion retires the bot's (and its sideworkers'), never removes it, so what is bound to one stays bound to it",
  agents: "the spawned agents' records: a bot's sideworkers go with it (`Sideworkers.expanded`), its scout runs stay, each with its own cleanup (D-4)",
  approvals: "the owner's record of what bots asked to do outside: a deletion withdraws those still waiting (`ConnectorWrites.forgetBot`) and keeps the rest under the deleted incarnation, so a bot made again under the name never sees or replays them",
  plugin_pending: "a deleted bot's data a plugin that was off still holds (P3.5): the row is that deletion's own record, by incarnation, drained when the plugin is next on",
  connector_bindings: "which bots use each connection, each by its incarnation (P4.4): not the records' own to clear; a deletion takes the bot off every connection through the scope `connector bindings` (each connector's `forgetBot`, `ConnectorBindings.forget`), and a bot made again under its name never matches its incarnation",
  inbox_message_generations: "the inbox generation each inbox event queued for a bot came from, by message (owner inbox-host, P5.5): a deletion fails the bot's queue, so a kept row names a message no bot is ever given again",
};

/**
 * Messages of each house's chat, under Household's ids (`m<n>`, counted in each channel: a message is named by its
 * channel and its id), and each pet's journal: the messages it was shown. A journal is
 * decided when a message is written, never by a filter on reading: it holds the record itself (one record, in as
 * many journals as it was meant for), so an edit is seen in each. Chat is its only user.
 */
export interface ChatRecords {
  /**
   * Remembers a message under the next id of its place's channel, with the refs of all its pieces (the first is
   * its `ref`), in the journals of `journals` (pets). One the house already has (a channel replaying) is returned
   * as it is (one its place's channel has: another channel's under the same ref is another message, D11): its journals
   * were decided when it was first written. Never throws for a place it cannot read (it is then in no channel). Kept
   * for good: the pets' history (`history-store.ts`).
   */
  remember(house: string, record: NewChatRecord): ChatRecord;
  /**
   * An edit: message `original` gets the edit's `ref` too, its new text and channel facts. Undefined if it is unknown
   * (in channel `channel`, Household's id, when given: as for `recordByRef`).
   */
  revise(house: string, original: string, ref: string, text: string, excerpt: string, facts: ChannelFacts, channel?: string): ChatRecord | undefined;
  /**
   * Whether message `id` of channel `channel` is in the pet's journal, after `floor` (`IncarnationStore.historyFloor`:
   * the agent under the name now; undefined, none: never).
   */
  inJournal(house: string, pet: string, channel: string, id: string, floor: number | undefined): boolean;
  /**
   * The records of `pet`'s conversation in channel `channel` (Household's id) after `floor`, newest first, at most
   * `limit` (`more`: there are older ones), older than message `before` of the channel when given: what it was shown
   * (its journal) and what is its own (`pet`: its words, Household's posts for it, its people's commands), never an
   * inbox event that was posted nowhere (a silent inbox's, kept for its history only).
   */
  botRecords(house: string, pet: string, channel: string, page: { floor: number; before?: number; limit: number }): { records: ChatRecord[]; more: boolean };
  /**
   * The choices of the message one of whose pieces is `ref` are made: a later press on it is answered, not taken.
   * `channel`, as for `recordByRef`.
   */
  markResolved(house: string, ref: string, channel?: string): void;
  /**
   * What the message one of whose pieces is `ref` shows now: `change` made to its look (`changedLook`). Nothing for a
   * ref no record has (a status post, a notice never recorded). `channel`, as for `recordByRef`.
   */
  setLook(house: string, ref: string, change: Partial<PostLook>, channel?: string): void;
  /** Message `id` of channel `channel` (Household's ids). */
  recordById(house: string, channel: string, id: string): ChatRecord | undefined;
  /**
   * The message one of whose pieces (or versions) is `ref`. A ref is its channel's own (another channel may mint the
   * same, D11): `channel` (Household's id) finds only that channel's message. Left out: whichever has it (tests,
   * maintenance); Chat always names the channel (`ChannelRecords`).
   */
  recordByRef(house: string, ref: string, channel?: string): ChatRecord | undefined;
  /** Whether a record of another channel than `channel` (Household's id) has piece `ref` as its channel gave it. */
  refElsewhere(house: string, ref: string, channel: string): boolean;
}

/**
 * The records as Chat reads them by a channel's ref: always of the channel it came through or went to (Household's id),
 * never whichever channel minted the same ref (D11).
 */
export type ChannelRecords = Omit<ChatRecords, "recordByRef" | "markResolved" | "setLook" | "revise"> & {
  recordByRef(house: string, ref: string, channel: string): ChatRecord | undefined;
  markResolved(house: string, ref: string, channel: string): void;
  setLook(house: string, ref: string, change: Partial<PostLook>, channel: string): void;
  revise(house: string, original: string, ref: string, text: string, excerpt: string, facts: ChannelFacts, channel: string): ChatRecord | undefined;
};

export type NewChatRecord = Omit<ChatRecord, "id" | "ref" | "text" | "resolved" | "at"> & { refs: string[]; text: string; journals: string[] };

/**
 * Household's ids of each house's channels and people (`c<n>`, `p<n>`), minted on first sight and kept for good;
 * Chat is its only user. Places have none: a place is known by its key.
 */
export interface ChatIds {
  /** The id of the channel Household knows by `key` (`channelKey`: kind and chat). */
  channelId(house: string, key: string): string;
  /** The key of channel `id`; undefined when the house has no such channel. */
  channelKeyOf(house: string, id: string): string | undefined;
  /** The id of the person the channel refers to as `ref`. */
  personId(house: string, ref: SenderRef): string;
  /** The channel's ref of person `id`; undefined when the house has no such person. */
  personRef(house: string, id: string): SenderRef | undefined;
}

/** The web UI's signed-in browsers, by a hash of their session id (never the id itself); WebAuth is its only user. */
export interface SessionStore {
  /** `expires`: ms since the epoch. */
  addSession(hash: string, expires: number): void;
  /** When the session ends (ms since the epoch); undefined when there is no such session. */
  sessionExpiry(hash: string): number | undefined;
  removeSession(hash: string): void;
  /** Forgets the sessions ended by `now`. */
  pruneSessions(now: number): void;
}

/** Small values that must survive restarts, such as a channel's position in its update stream. */
export interface KeyValueStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
}

/**
 * Inboxes' incarnations (owner `inbox-host`, `infra/inbox-host-store.ts`): what Household keeps for an inbox (its polling
 * state under `house.inboxes.v1.<house>/<name>`) belongs to one generation of its id, handed out once and never again.
 * The state is written only while that generation is live, and goes with it; an inbox event queued for a bot records the
 * generation it came from. While `inboxesProblem` says why, none of the rest may be used: inboxes are unavailable.
 */
export interface InboxIncarnationStore {
  /** Why inboxes are unavailable now (their owner's records could not be upgraded, or a newer Household's are kept); none: usable. */
  inboxesProblem(): string | undefined;
  /** The live generation of inbox `inbox` of `house`, if it has one. */
  inboxGeneration(house: string, inbox: string): number | undefined;
  /** Whether generation `generation` keeps the event ids its inbox had before generations were kept (one the upgrade gave it). */
  inboxLegacyIds(generation: number): boolean;
  /** A generation for an inbox with none live (its state as kept, if any, stays its); the live one otherwise. */
  ensureInboxGeneration(house: string, inbox: string): number;
  /**
   * A new generation, in one transaction: the live one (if any) retired (`retireInbox`, `ended`), whatever else is kept
   * under its id (a state) gone, and its events queued before generations were kept, not finished yet (waiting, or
   * given and not answered), withdrawn (`rejected`): the inbox made now is not theirs.
   */
  newInboxGeneration(house: string, inbox: string): { generation: number; ended?: number };
  /** Writes the inbox's state only while `generation` is live, in one statement; false when it is not (nothing written). */
  saveInboxState(house: string, inbox: string, generation: number, value: string): boolean;
  /**
   * Ends the inbox's live generation if it is at most `atMost`, in one transaction with its state; the generation it
   * ended, if any. Its events queued for bots are not touched here: one being given finishes, the rest are withdrawn
   * by the mailboxes (no longer of a live generation).
   */
  retireInbox(house: string, inbox: string, atMost: number): number | undefined;
  /** Every live generation. */
  inboxGenerations(): { house: string; inbox: string; generation: number }[];
  /** The highest generation ever handed out (0: none): any handed out after this read is higher. */
  inboxGenerationMark(): number;
  /** The generation inbox event `message` came from, as kept beside it; none when it has none (or is no inbox event). */
  messageInboxGeneration(message: number): number | undefined;
  /**
   * The inbox events of `inbox` not finished yet (waiting, or given and not answered) that have no generation (queued
   * before generations were kept, or by an older Household) take `generation`. How many.
   */
  adoptLegacyInboxEvents(house: string, inbox: string, generation: number): number;
}

/** Moves what Household keeps of an inbox to a new name (`SqliteStore.renameInbox`); suppresses what it kept (`suppressInbox`). */
export interface InboxRenaming {
  renameInbox(house: string, from: string, to: string): void;
  /** `page`: how many rows one read takes at most. */
  suppressInbox(house: string, inbox: string, suppress: InboxSuppression, page?: number): SuppressedRows;
  /** What an inbox's latest archived event says of it (its kind, its title then); none without one. */
  inboxArchive(house: string, inbox: string): { kind: string; title: string } | undefined;
  /** Every inbox (by workspace and name) of which this database holds anything: events, posts, deliveries, a state. */
  inboxesKept(): { house: string; inbox: string }[];
  /** `work` in one transaction of this database (its key-value records included). */
  transaction<T>(work: () => T): T;
}

/** An archived inbox event's fields `suppressInbox` may rewrite (`app/inbox-masking.ts` names the content ones). */
export interface StoredEventRow { inbox_title: string; title: string; text: string; metadata: string; url: string | null }
/** The chat record of an inbox's post. */
export interface StoredRecordRow { text: string | null; excerpt: string; facts: string | null }
/** A message a bot was or is to be given from an inbox. */
export interface StoredMessageRow { text: string; meta: string | null }

/** How `suppressInbox` rewrites one inbox's rows, a shape at a time; `state`: its polling state (JSON). */
export interface InboxSuppression {
  event(row: StoredEventRow): StoredEventRow;
  record(row: StoredRecordRow): StoredRecordRow;
  message(row: StoredMessageRow): StoredMessageRow;
  state(json: string): string;
}
/** How many rows of each kind `suppressInbox` read (and rewrote): that inbox's own only. */
export interface SuppressedRows { events: number; records: number; messages: number }

/** The keys a key-value store holds under a prefix: for a migration that removes a family of them. */
export interface KeyListing {
  keysWithPrefix(prefix: string): string[];
  /**
   * The rows under a prefix (matched as text), in key order, at most `limit` and `maxChars` of keys and values in all,
   * read one at a time: `tooLarge` when there was more than that much (a plugin's `ctx.kv.list`).
   */
  entriesWithPrefix(prefix: string, limit: number, maxChars: number): { rows: { key: string; value: string }[]; tooLarge: boolean };
}

interface Row {
  id: number;
  pet: string;
  text: string;
  status: MessageStatus;
  origin: Message["origin"];
  ref: string | null;
  edits: string | null;
  meta: string | null;
  place: string | null;
  facts: string | null;
  attachments: string | null;
}

const toMessage = ({ id, text, status, origin, ref, edits, meta, place, facts, attachments }: Row): Message => ({
  id,
  text,
  status,
  origin,
  ...(ref === null ? {} : { ref: ref as MessageRef }),
  ...(edits === null ? {} : { edits: edits as MessageRef }),
  ...(meta === null ? {} : { header: JSON.parse(meta) as Header }),
  ...(place === null ? {} : { place }),
  ...(facts === null ? {} : { facts: JSON.parse(facts) as External }),
  ...(attachments === null ? {} : { attachments: JSON.parse(attachments) as Attachment[] }),
});

export interface ChatRow {
  seq: number;
  ref: string;
  /** The key of the record's place (migration 13; an id from migration 7 until then). */
  place: string;
  /** Household's id of the place's channel (migration 13). */
  channel_id: string | null;
  pet: string;
  sender: string;
  excerpt: string;
  text: string | null;
  relayed: number;
  /** JSON, `ChannelFacts`: a person's message's channel facts (migration 13; its header's `channel` from migration 11). */
  facts: string | null;
  resolved: number;
  outgoing?: string | null;
  created: string;
  /** JSON, `PostLook`: how it shows now (migration 23); NULL as posted. */
  look?: string | null;
}

/**
 * A post's ref as `chat_refs` keeps it when another channel's record has that ref already (`indexRef`): under its own
 * channel's name (Household's id), behind a separator no channel's ref starts with. Never shown, never parsed.
 */
const scopedRef = (channel: string, ref: string) => `${SCOPE}${channel}${SCOPE}${ref}`;
/** The separator of `scopedRef`: a control character, which no channel's ref may carry (`refShaped`). */
const SCOPE = "\u001f";

/** A look as the column keeps it: NULL when it says nothing. */
const lookColumn = (look: PostLook | undefined): string | null => (look && Object.keys(look).length > 0 ? JSON.stringify(look) : null);

/** The look the column holds: none when it holds none, or nothing readable (a look never stops a record being read). */
function lookOf(column: string | null | undefined): PostLook | undefined {
  if (!column) return undefined;
  try {
    const look: unknown = JSON.parse(column);
    return look !== null && typeof look === "object" && !Array.isArray(look) ? (look as PostLook) : undefined;
  } catch {
    return undefined;
  }
}

export const toRecord = ({ seq, ref, place, pet, sender, excerpt, text, relayed, facts, resolved, outgoing, created, look: column }: ChatRow): ChatRecord => {
  const look = lookOf(column);
  return {
    id: makeId("message", seq),
    ref: ref as ChatRecord["ref"],
    place,
    pet,
    sender: JSON.parse(sender) as ChatSender,
    excerpt,
    ...(text === null ? {} : { text }),
    ...(relayed ? { relayed: true as const } : {}),
    ...(facts === null ? {} : { facts: JSON.parse(facts) as ChannelFacts }),
    ...(resolved ? { resolved: true as const } : {}),
    ...(outgoing ? { outgoing: JSON.parse(outgoing) as ChatRecord["outgoing"] } : {}),
    ...(look ? { look } : {}),
    at: created,
  };
};

/** The mode of the database's files: its owner's alone. */
const PRIVATE_FILE = 0o600;

/**
 * The database's files (`path`, its WAL and shared-memory files, those there) made its owner's alone, a missing database
 * created so. One that cannot be (another user's file) stays as it is: what is said of it, one line each, never a
 * failure, so an upgrade never stops a working install.
 */
export function privateFiles(path: string, chmod: (path: string, mode: number) => void = chmodSync): string[] {
  const warnings: string[] = [];
  if (!existsSync(path)) closeSync(openSync(path, "a", PRIVATE_FILE));
  for (const each of [path, `${path}-wal`, `${path}-shm`]) {
    try { chmod(each, PRIVATE_FILE); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") warnings.push(`database file ${each} could not be made readable by its owner alone (${code ?? "an error"}): it stays as it is; chmod 600 it yourself`);
    }
  }
  return warnings;
}

/**
 * The owners of Household's database, in the order they migrate: its core (required), then the plugin host's records
 * (optional: when they fail, local plugins are unknown that start, and nothing else stops), then the connectors' bindings
 * (optional: when they fail, no bot uses any connector that run, `ConnectorBindings` answering fail-closed), then the
 * workspaces credential sources have accounts in (optional, G2: when it fails, no source's account is shown, added or
 * used, `SourceAccounts.hidden`). The optional owners are unknown to older Households (`source-host` to 0.23 and before),
 * which leave their tables alone: a downgrade still opens it.
 */
export const householdRegistry = () => new MigrationRegistry([coreMigrations(), pluginHostMigrations(), connectorHostMigrations(), sourceHostMigrations(), inboxHostMigrations()]);

/** SQLite in the state dir (`:memory:` in tests). Only the daemon opens it: the control socket keeps it single. */
export class SqliteStore implements MessageStore, KeyValueStore, KeyListing, InboxIncarnationStore, InboxRenaming, ChatRecords, ChatIds, SessionStore, BotRecords {
  private readonly db: Database;
  readonly inboxEvents: InboxEventStore;
  readonly whatsapp: WhatsAppStore;
  readonly incarnations: IncarnationStore;
  /** Which bot plugins' scheduled turns are for (owner `plugin-host`): issued, forgotten and swept by core alone. */
  readonly turnTargets: TurnTargetStore;
  /**
   * What waits for a transaction of this connection to commit (`AfterCommit`): every transaction here that may defer
   * work (a status change, a deletion, a scheduled turn, a plugin's `ctx.storage.transaction`) runs through it.
   */
  readonly commits: AfterCommit;
  /** Scheduled turns' core side: their messages written and framed by core, their statuses and events told after commit. */
  readonly turns: ScheduledTurns;
  /** The spawned agents' records (core/agent-records.ts). */
  readonly agentRecords: AgentRecordStore;
  /** The stored approvals (core/approval-records.ts). */
  readonly approvals: ApprovalStore;
  /** The local plugins' records (owner `plugin-host`): they refuse when its tables could not be made. */
  readonly plugins: SqlitePluginRecords;
  /** The connectors' bindings (owner `connector-host`): unreadable when its tables could not be made. */
  readonly connectorBindings: SqliteConnectorBindingStore;
  /** Which workspaces plugins' credential sources have accounts in (owner `source-host`): unreadable when its table could not be made. */
  readonly sourceHouses: SqliteSourceHouseStore;
  /** Its files that could not be made its owner's alone as it opened, one line each (`privateFiles`). */
  readonly fileWarnings: readonly string[];
  /** The owners' data its schema migration left behind as it opened (newer than this Household knows, or failed). */
  readonly dataProblems: readonly OwnerProblem[];
  /** Who hears a message's status change, by its origin: every write of a status notifies them in its transaction. */
  private readonly statuses = new MessageStatusListeners();

  /**
   * `registry`: whose schema it migrates as it opens, after the frozen history; Household's own core unless given.
   * `legacyBotRows`: where plugins' tables from before they were plugins name their bots (`LegacyGrant.botRows`): the
   * records count those rows as a bot's and delete them at its deletion, whether the plugin is on or not.
   */
  constructor(path: string, registry = householdRegistry(), private readonly legacyBotRows: readonly LegacyBotRows[] = []) {
    const file = path !== ":memory:" && !path.startsWith("file:");
    // Its owner's alone, as household.yaml: it holds connector passwords and tokens. Made so (or tightened: one an older
    // Household made with the umask) before SQLite opens it, so the WAL and shared-memory files it makes take that mode.
    this.fileWarnings = file ? privateFiles(path) : [];
    this.db = new Database(path, { create: true, strict: true });
    // Another connection migrating it as it opens (`migrate`) holds the write lock a while: wait for it, while this one
    // migrates only. Then as before: the daemon's writes never block its event loop waiting for a lock.
    const { timeout } = this.db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!;
    this.db.run("PRAGMA busy_timeout = 5000");
    try {
      this.walMode();
      this.durable();
      this.secureDelete();
      this.dataProblems = migrate(this.db, registry);
    } finally {
      this.db.run(`PRAGMA busy_timeout = ${timeout}`);
    }
    this.commits = new AfterCommit(this.db);
    this.turns = new ScheduledTurns(this.db, this.commits, this.statuses);
    this.inboxEvents = new InboxEventStore(this.db);
    this.whatsapp = new WhatsAppStore(this.db);
    this.incarnations = new IncarnationStore(this.db);
    this.turnTargets = new TurnTargetStore(this.db);
    this.agentRecords = new SqliteAgentRecords(this.db);
    this.approvals = new SqliteApprovalStore(this.db);
    this.plugins = new SqlitePluginRecords(this.db);
    this.connectorBindings = new SqliteConnectorBindingStore(this.db);
    this.sourceHouses = new SqliteSourceHouseStore(this.db);
  }

  /**
   * Plugins' data in this database (grant `storage`), on this connection: their owners' migrations and their guarded
   * handles. `copyAside`: copies the database aside before a plugin's data is upgraded, and says where.
   */
  pluginStorage(copyAside: (owner: string) => string): SqlitePluginStorage {
    return new SqlitePluginStorage(this.db, copyAside, this.commits);
  }

  /**
   * Every commit synced (`synchronous = FULL`), and every checkpoint that moves the log into the database's file with a
   * full barrier (`checkpoint_fullfsync`, macOS' F_FULLFSYNC): an approval claimed for execution is never forgotten by a
   * power cut, so never approved twice (p2-design.md §2.4). Read back: a database that does not take them is refused.
   */
  private durable(): void {
    this.db.run("PRAGMA synchronous = FULL");
    this.db.run("PRAGMA checkpoint_fullfsync = ON");
    const synchronous = this.db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous;
    const checkpoint = this.db.query<{ checkpoint_fullfsync: number }, []>("PRAGMA checkpoint_fullfsync").get()?.checkpoint_fullfsync;
    if (synchronous !== 2 || checkpoint !== 1) throw new HouseholdError(`the database ${this.db.filename} does not keep its writes safe on disk (synchronous ${synchronous ?? "unknown"}, checkpoint_fullfsync ${checkpoint ?? "unknown"}): Household won't start on it`);
  }

  /**
   * The log (WAL) moved into the database's file and emptied (`wal_checkpoint(TRUNCATE)`): after a secret is deleted
   * (a GitHub App's private key with its account), no earlier copy of its page stays in the log. Busy readers make it
   * a partial checkpoint, never an error; the next one finishes it.
   */
  checkpoint(): void {
    this.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /**
   * What is deleted is overwritten with zeros (`secure_delete`), not left in the file's free space: a GitHub App's private
   * key deleted with its account, a secret's row, leave no copy in household.db for whoever reads the file later. Read
   * back: a database that does not take it is refused.
   */
  private secureDelete(): void {
    this.db.run("PRAGMA secure_delete = ON");
    const on = this.db.query<{ secure_delete: number }, []>("PRAGMA secure_delete").get()?.secure_delete;
    if (on !== 1) throw new HouseholdError(`the database ${this.db.filename} does not overwrite what is deleted (secure_delete ${on ?? "unknown"}): Household won't start on it`);
  }

  /**
   * The database in WAL mode, set once: another connection that opened a new database at the same moment may have
   * set it and be writing already, and setting it then fails without waiting.
   */
  private walMode(): void {
    const wal = () => this.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode === "wal";
    if (wal()) return;
    try {
      this.db.run("PRAGMA journal_mode = WAL");
    } catch (error) {
      this.db.query("SELECT count(*) FROM sqlite_master").get(); // reads the file's header: its mode, as the other set it
      if (!wal()) throw error;
    }
  }

  turnEvent(ids: number[], event: AgentEvent) { this.turns.agentEvent(ids, event); }

  add(house: string, pet: string, { text, origin, ref, edits, header, place, facts, attachments, inboxGeneration }: MessageDraft, status: MessageStatus = "received"): Message {
    // The header is kept in the column `meta`, so a redelivered message has the same one. An inbox event's generation
    // beside it (owner `inbox-host`), in the same transaction.
    return this.commits.run(() => {
      const row = this.db
        .query<Row, [string, string, string, string, string, string | null, string | null, string | null, string | null, string | null, string | null]>(
          "INSERT INTO messages (house, pet, text, status, origin, ref, edits, meta, place, facts, attachments) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
        )
        .get(house, pet, text, status, origin, ref ?? null, edits ?? null, header ? JSON.stringify(header) : null, place ?? null, facts ? JSON.stringify(facts) : null, attachments?.length ? JSON.stringify(attachments) : null)!;
      if (inboxGeneration !== undefined) this.db.run("INSERT INTO inbox_message_generations (message, generation) VALUES (?, ?)", [row.id, inboxGeneration]);
      return toMessage(row);
    });
  }

  setStatus(id: number, status: MessageStatus, expected?: MessageStatus): boolean {
    // The status read and written under one write lock (`BEGIN IMMEDIATE`, as the single UPDATE took it), with what
    // the listeners write: a change that rolls back takes theirs with it.
    // Its origin's owner hears of it after commit (`commits`), unless it listens inside it (`statuses`).
    return this.commits.run((): boolean => {
      const before = this.db.query<{ origin: Message["origin"]; status: MessageStatus }, [number]>("SELECT origin, status FROM messages WHERE id = ?").get(id);
      if (!before || (expected !== undefined && before.status !== expected)) return false;
      this.db.run("UPDATE messages SET status = ?, updated = strftime('%Y-%m-%dT%H:%M:%fZ') WHERE id = ?", [status, id]);
      if (before.status !== status) this.statuses.notify({ id, origin: before.origin, from: before.status, to: status });
      return true;
    });
  }

  setText(id: number, text: string): void {
    this.db.run("UPDATE messages SET text = ?, updated = strftime('%Y-%m-%dT%H:%M:%fZ') WHERE id = ?", [text, id]);
  }

  setAttachments(id: number, attachments: Attachment[]): void {
    this.db.run("UPDATE messages SET attachments = ?, updated = strftime('%Y-%m-%dT%H:%M:%fZ') WHERE id = ?", [JSON.stringify(attachments), id]);
  }

  byRef(house: string, ref: MessageRef, channel?: string): (Message & { pet: string }) | undefined {
    // A place key names its channel after its first `@` (`parsePlaceKey`).
    const row = channel === undefined
      ? this.db.query<Row, [string, string, string]>("SELECT * FROM messages WHERE house = ? AND (ref = ? OR edits = ?) AND (place IS NULL OR instr(place, '@') = 0) ORDER BY id DESC LIMIT 1").get(house, ref, ref)
      : this.db.query<Row, [string, string, string, string]>(
        "SELECT * FROM messages WHERE house = ? AND (ref = ? OR edits = ?) AND instr(place, '@') > 0 AND substr(place, instr(place, '@') + 1) = ? ORDER BY id DESC LIMIT 1",
      ).get(house, ref, ref, channel);
    return row ? { ...toMessage(row), pet: row.pet } : undefined;
  }

  unfinished(house: string, pet: string): Message[] {
    return this.db
      .query<Row, [string, string]>(
        "SELECT * FROM messages WHERE house = ? AND pet = ? AND status IN ('received', 'dispatching', 'delivered') ORDER BY id",
      )
      .all(house, pet)
      .map(toMessage);
  }

  rejectedAfter(house: string, pet: string, after: number): number[] {
    return this.db
      .query<{ id: number }, [string, string, number]>("SELECT id FROM messages WHERE house = ? AND pet = ? AND status = 'rejected' AND origin != 'inbox' AND id > ? ORDER BY id")
      .all(house, pet, after)
      .map(({ id }) => id);
  }

  forgetBot(house: string, pet: string, incarnation?: string): void {
    this.commits.run(() => {
      const failing = this.db
        .query<{ id: number; origin: Message["origin"]; status: MessageStatus }, [string, string]>("SELECT id, origin, status FROM messages WHERE house = ? AND pet = ? AND status IN ('received', 'dispatching', 'delivered') ORDER BY id")
        .all(house, pet);
      this.db.run("UPDATE messages SET status = 'failed', updated = strftime('%Y-%m-%dT%H:%M:%fZ') WHERE house = ? AND pet = ? AND status IN ('received', 'dispatching', 'delivered')", [house, pet]);
      for (const { id, origin, status } of failing) this.statuses.notify({ id, origin, from: status, to: "failed" });
      this.turnTargets.forget(house, pet, incarnation);
      this.turns.forgetKept(house, pet);
      // Its rows in plugins' tables from before they were plugins, at once, whether the plugin is on or not: an older
      // Household reads them by name, and nothing of them is left pending for a later purge (P5.4 review, H1, H2).
      forgetLegacyBotRows(this.db, this.legacyBotRows, house, pet);
      this.db.run("DELETE FROM chat_journal WHERE house = ? AND pet = ?", [house, pet]);
      this.db.run("DELETE FROM inbox_event_pets WHERE pet = ? AND event IN (SELECT id FROM inbox_events WHERE house = ?)", [pet, house]);
    });
  }

  /**
   * Whether the records hold anything of the bot's (`BOT_TABLES`, but memory's: its hook's), plugins' legacy rows
   * included (scheduled tasks'), as a deleted bot that ran leaves until `forgetBot`.
   */
  botsWithRecords(house: string): string[] {
    const names = this.db.query<{ pet: string }, string[]>(`SELECT pet FROM messages WHERE house = ? AND status IN ('received', 'dispatching', 'delivered') UNION SELECT pet FROM chat_journal WHERE house = ?`).all(house, house).map((row) => row.pet);
    return [...new Set([...names, ...legacyBotNames(this.db, this.legacyBotRows, house)])];
  }

  hasBotRecords(house: string, pet: string): boolean {
    const any = (sql: string, ...args: string[]) => this.db.query<{ one: number }, string[]>(`SELECT 1 AS one FROM ${sql} LIMIT 1`).get(...args) !== null;
    return any("messages WHERE house = ? AND pet = ? AND status IN ('received', 'dispatching', 'delivered')", house, pet)
      || any("chat_journal WHERE house = ? AND pet = ?", house, pet) || hasLegacyBotRows(this.db, this.legacyBotRows, house, pet);
  }

  remember(house: string, { refs, journals, ...record }: NewChatRecord): ChatRecord {
    return this.db.transaction(() => {
      const at = parsePlaceKey(record.place);
      const channel = at ? this.channelId(house, at.channel) : null;
      // Known in its own channel only: another channel's post under the same ref is another post (D11).
      const known = this.recordByRef(house, refs[0]!, channel ?? undefined);
      if (known) return known;
      // Each channel counts on from its last message, and from the house's last one before K2 (migration 13).
      const { seq } = this.db
        .query<{ seq: number }, [string, string | null, string]>(
          "SELECT MAX(COALESCE((SELECT MAX(seq) FROM chat_messages WHERE house = ?1 AND channel_id IS ?2), 0), COALESCE((SELECT CAST(value AS INTEGER) FROM state WHERE key = ?3), 0)) + 1 AS seq",
        )
        .get(house, channel, floorKey(house))!;
      const key = Number(
        this.db.run("INSERT INTO chat_messages (house, channel_id, seq, ref, place, pet, sender, excerpt, text, relayed, facts, outgoing, look) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
          house, channel, seq, refs[0]!, record.place, record.pet, JSON.stringify(record.sender), record.excerpt, record.text, record.relayed ? 1 : 0, factsColumn(record.facts), record.outgoing ? JSON.stringify(record.outgoing) : null, lookColumn(record.look),
        ]).lastInsertRowid,
      );
      for (const ref of refs) this.indexRef(house, channel, ref, key);
      for (const pet of journals) this.db.run("INSERT OR IGNORE INTO chat_journal (house, pet, record) VALUES (?, ?, ?)", [house, pet, key]);
      return this.recordAt(key)!.record;
    })();
  }

  revise(house: string, original: string, ref: string, text: string, excerpt: string, facts: ChannelFacts, channel?: string): ChatRecord | undefined {
    return this.db.transaction(() => {
      const key = this.keyOf(house, original, channel);
      if (key === undefined) return undefined;
      this.db.run("UPDATE chat_messages SET text = ?, excerpt = ?, facts = ? WHERE id = ?", [text, excerpt, factsColumn(facts), key]);
      this.indexRef(house, this.recordAt(key)?.channel ?? null, ref, key);
      return this.recordAt(key)?.record;
    })();
  }

  /**
   * Piece `ref` of record `key` (of channel `channel`, Household's id), findable by it from now on. A ref is its channel's
   * own: one another channel's record has already (a messenger minting the same, D11) is kept under its channel's name
   * (`scopedRef`), so neither channel's post takes the other's place. The same channel's: the first stays, as ever.
   */
  private indexRef(house: string, channel: string | null, ref: string, key: number): void {
    // A ref in the separator's form (no channel's: refused at the boundary) is kept only under its channel's name, never
    // as it is, so it can never stand in for another channel's kept form.
    if (ref.startsWith(SCOPE)) {
      this.db.run("INSERT OR IGNORE INTO chat_refs (house, ref, record) VALUES (?, ?, ?)", [house, scopedRef(channel ?? "", ref), key]);
      return;
    }
    const taken = this.db.query<{ record: number; channel: string | null }, [string, string]>(
      "SELECT chat_refs.record, chat_messages.channel_id AS channel FROM chat_refs LEFT JOIN chat_messages ON chat_messages.id = chat_refs.record WHERE chat_refs.house = ? AND chat_refs.ref = ?",
    ).get(house, ref);
    if (!taken) this.db.run("INSERT INTO chat_refs (house, ref, record) VALUES (?, ?, ?)", [house, ref, key]);
    else if (taken.record !== key && channel !== null && taken.channel !== channel) this.db.run("INSERT OR IGNORE INTO chat_refs (house, ref, record) VALUES (?, ?, ?)", [house, scopedRef(channel, ref), key]);
  }

  /** Record `key` (`chat_messages.id`), with Household's id of its channel. */
  private recordAt(key: number): { record: ChatRecord; channel: string | null } | undefined {
    const row = this.db.query<ChatRow, [number]>("SELECT * FROM chat_messages WHERE id = ?").get(key);
    return row ? { record: toRecord(row), channel: row.channel_id } : undefined;
  }

  inJournal(house: string, pet: string, channel: string, id: string, floor: number | undefined): boolean {
    const parsed = parseId(id);
    if (parsed?.kind !== "message" || floor === undefined) return false;
    return (
      this.db
        .query<{ id: number }, [string, string, string, number, number]>(
          "SELECT chat_messages.id FROM chat_journal JOIN chat_messages ON chat_messages.id = chat_journal.record WHERE chat_journal.house = ? AND chat_journal.pet = ? AND chat_messages.channel_id = ? AND chat_messages.seq = ? AND chat_messages.id > ?",
        )
        .get(house, pet, channel, parsed.seq, floor) !== null
    );
  }

  botRecords(house: string, pet: string, channel: string, { floor, before, limit }: { floor: number; before?: number; limit: number }): { records: ChatRecord[]; more: boolean } {
    // Both halves past the floor: the journal's and the pet's own; a silent inbox's event has no post, only its own ref.
    const rows = this.db
      .query<ChatRow, [string, string, number, number, string, string, string, number]>(
        `SELECT * FROM chat_messages WHERE house = ?1 AND channel_id = ?2 AND id > ?3 AND seq < ?4 AND ref NOT LIKE 'house-inbox:%'
          AND (pet = ?5 OR id IN (SELECT record FROM chat_journal WHERE house = ?6 AND pet = ?7)) ORDER BY seq DESC LIMIT ?8`,
      )
      .all(house, channel, floor, before ?? Number.MAX_SAFE_INTEGER, pet, house, pet, limit + 1);
    return { records: rows.slice(0, limit).map(toRecord), more: rows.length > limit };
  }

  markResolved(house: string, ref: string, channel?: string): void {
    const key = this.keyOf(house, ref, channel);
    if (key !== undefined) this.db.run("UPDATE chat_messages SET resolved = 1 WHERE id = ?", [key]);
  }

  setLook(house: string, ref: string, change: Partial<PostLook>, channel?: string): void {
    this.db.transaction(() => {
      const key = this.keyOf(house, ref, channel);
      if (key === undefined) return;
      const row = this.db.query<{ look: string | null }, [number]>("SELECT look FROM chat_messages WHERE id = ?").get(key);
      if (!row) return;
      const look = changedLook(lookOf(row.look) ?? {}, change);
      this.db.run("UPDATE chat_messages SET look = ? WHERE id = ?", [lookColumn(look), key]);
    })();
  }

  recordById(house: string, channel: string, id: string): ChatRecord | undefined {
    const parsed = parseId(id);
    if (parsed?.kind !== "message") return undefined;
    const row = this.db.query<ChatRow, [string, string, number]>("SELECT * FROM chat_messages WHERE house = ? AND channel_id = ? AND seq = ?").get(house, channel, parsed.seq);
    return row ? toRecord(row) : undefined;
  }

  recordByRef(house: string, ref: string, channel?: string): ChatRecord | undefined {
    const key = this.keyOf(house, ref, channel);
    return key === undefined ? undefined : this.recordAt(key)?.record;
  }

  refElsewhere(house: string, ref: string, channel: string): boolean {
    // As the channel gave it: kept so by the record that had it first (`indexRef`), whatever channel that was.
    return this.db.query<{ one: number }, [string, string, string]>(
      "SELECT 1 AS one FROM chat_refs JOIN chat_messages ON chat_messages.id = chat_refs.record WHERE chat_refs.house = ? AND chat_refs.ref = ? AND chat_messages.channel_id IS NOT ?",
    ).get(house, ref, channel) !== null;
  }

  /**
   * The key (`chat_messages.id`) of the record one of whose pieces (or versions) is `ref`: of channel `channel`
   * (Household's id) when given, by its ref as kept or under its channel's name (`indexRef`).
   */
  private keyOf(house: string, ref: string, channel?: string): number | undefined {
    // One in the separator's form is found only as `indexRef` kept it: under its channel's name.
    if (ref.startsWith(SCOPE)) {
      return channel === undefined ? undefined : this.db.query<{ record: number }, [string, string, string]>(
        "SELECT chat_refs.record FROM chat_refs JOIN chat_messages ON chat_messages.id = chat_refs.record WHERE chat_refs.house = ? AND chat_refs.ref = ? AND chat_messages.channel_id = ?",
      ).get(house, scopedRef(channel, ref), channel)?.record;
    }
    if (channel === undefined) return this.db.query<{ record: number }, [string, string]>("SELECT record FROM chat_refs WHERE house = ? AND ref = ?").get(house, ref)?.record;
    return this.db.query<{ record: number }, [string, string, string, string]>(
      `SELECT chat_refs.record FROM chat_refs JOIN chat_messages ON chat_messages.id = chat_refs.record
        WHERE chat_refs.house = ?1 AND chat_refs.ref IN (?2, ?3) AND chat_messages.channel_id = ?4 ORDER BY chat_refs.ref = ?2 DESC LIMIT 1`,
    ).get(house, ref, scopedRef(channel, ref), channel)?.record;
  }

  channelId(house: string, key: string): string {
    return makeId("channel", mint(this.db, house, "channel", key));
  }

  channelKeyOf(house: string, id: string): string | undefined {
    const parsed = parseId(id);
    return parsed?.kind === "channel" ? this.known(house, "channel", parsed.seq) : undefined;
  }

  personId(house: string, ref: SenderRef): string {
    return makeId("person", mint(this.db, house, "person", ref));
  }

  personRef(house: string, id: string): SenderRef | undefined {
    const parsed = parseId(id);
    return parsed?.kind === "person" ? (this.known(house, "person", parsed.seq) as SenderRef | undefined) : undefined;
  }

  /** What channel or person number `seq` of the house stands for (a channel's key, a person's ref). */
  private known(house: string, kind: "channel" | "person", seq: number): string | undefined {
    return this.db.query<{ value: string }, [string, string, number]>("SELECT value FROM chat_ids WHERE house = ? AND kind = ? AND seq = ?").get(house, kind, seq)?.value;
  }

  get(key: string): string | undefined {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(key)?.value;
  }

  set(key: string, value: string): void {
    this.db.run("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [key, value]);
  }

  delete(key: string): void {
    this.db.run("DELETE FROM state WHERE key = ?", [key]);
  }

  inboxesProblem(): string | undefined {
    return inboxHostReadable(this.db) ? undefined : "Inboxes are unavailable: Household could not bring their records up to this version (house doctor says why); nothing of them is checked or delivered meanwhile";
  }

  inboxGeneration(house: string, inbox: string): number | undefined {
    return this.db.query<{ generation: number }, [string, string]>("SELECT generation FROM inbox_incarnations WHERE house = ? AND inbox = ?").get(house, inbox)?.generation;
  }

  inboxLegacyIds(generation: number): boolean {
    return this.db.query<{ legacy: number }, [number]>("SELECT legacy_ids AS legacy FROM inbox_incarnations WHERE generation = ?").get(generation)?.legacy === 1;
  }

  ensureInboxGeneration(house: string, inbox: string): number {
    this.db.run("INSERT OR IGNORE INTO inbox_incarnations (house, inbox) VALUES (?, ?)", [house, inbox]);
    return this.inboxGeneration(house, inbox)!;
  }

  newInboxGeneration(house: string, inbox: string): { generation: number; ended?: number } {
    return this.commits.run(() => {
      const ended = this.retireInbox(house, inbox, Number.MAX_SAFE_INTEGER);
      this.delete(`house.inboxes.v1.${house}/${inbox}`);
      // Its events queued before generations were kept, not finished yet, are not the new inbox's: withdrawn for good.
      const prefix = `house-inbox:${inbox}:`;
      const legacy = this.db.query<{ id: number; status: MessageStatus }, [string, number, string]>(
        `SELECT id, status FROM messages WHERE house = ? AND origin = 'inbox' AND status IN ('received', 'delivered') AND substr(ref, 1, ?) = ?
          AND id NOT IN (SELECT message FROM inbox_message_generations)`,
      ).all(house, prefix.length, prefix);
      for (const { id, status } of legacy) this.setStatus(id, "rejected", status);
      return { generation: this.ensureInboxGeneration(house, inbox), ...(ended === undefined ? {} : { ended }) };
    });
  }

  saveInboxState(house: string, inbox: string, generation: number, value: string): boolean {
    return this.db.run(
      `INSERT INTO state (key, value) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM inbox_incarnations WHERE house = ?3 AND inbox = ?4 AND generation = ?5)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [`house.inboxes.v1.${house}/${inbox}`, value, house, inbox, generation],
    ).changes > 0;
  }

  retireInbox(house: string, inbox: string, atMost: number): number | undefined {
    return this.commits.run(() => {
      const generation = this.db.query<{ generation: number }, [string, string, number]>("SELECT generation FROM inbox_incarnations WHERE house = ? AND inbox = ? AND generation <= ?").get(house, inbox, atMost)?.generation;
      if (generation === undefined) return undefined;
      this.db.run("DELETE FROM inbox_incarnations WHERE generation = ?", [generation]);
      this.delete(`house.inboxes.v1.${house}/${inbox}`);
      return generation;
    });
  }

  inboxGenerations(): { house: string; inbox: string; generation: number }[] {
    return this.db.query<{ house: string; inbox: string; generation: number }, []>("SELECT house, inbox, generation FROM inbox_incarnations ORDER BY generation").all();
  }

  inboxGenerationMark(): number {
    return this.db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'inbox_incarnations'").get()?.seq ?? 0;
  }

  messageInboxGeneration(message: number): number | undefined {
    return this.db.query<{ generation: number }, [number]>("SELECT generation FROM inbox_message_generations WHERE message = ?").get(message)?.generation;
  }

  adoptLegacyInboxEvents(house: string, inbox: string, generation: number): number {
    const prefix = `house-inbox:${inbox}:`;
    return this.db.run(
      `INSERT INTO inbox_message_generations (message, generation)
        SELECT id, ? FROM messages WHERE house = ? AND origin = 'inbox' AND status IN ('received', 'delivered') AND substr(ref, 1, ?) = ?
          AND id NOT IN (SELECT message FROM inbox_message_generations)`,
      [generation, house, prefix.length, prefix],
    ).changes;
  }

  /**
   * Moves everything Household keeps of inbox `from` of `house` to the name `to`, in one transaction: its polling
   * state (`house.inboxes.v1.<house>/<name>`, kept as it is when `to` has one already), its event history, the refs
   * of its chat posts and of the deliveries still queued for bots (`house-inbox:<name>:…`), the facts those carry
   * (`"inbox":"<name>"`), and the sender bots know it as (`inbox:<name>`). Idempotent: run again, it finds nothing
   * left under `from`.
   */
  renameInbox(house: string, from: string, to: string): void {
    const prefix = (name: string) => `house-inbox:${name}:`;
    this.db.transaction(() => {
      const state = this.get(`house.inboxes.v1.${house}/${from}`);
      if (state !== undefined) {
        if (this.get(`house.inboxes.v1.${house}/${to}`) === undefined) this.set(`house.inboxes.v1.${house}/${to}`, state);
        this.delete(`house.inboxes.v1.${house}/${from}`);
      }
      // Its incarnation goes with its state: `to`'s own when it has one already, `from`'s moved to `to` otherwise
      // (none to move while inboxes are unavailable: their records are left as they are).
      if (this.inboxesProblem() === undefined) {
        if (this.inboxGeneration(house, to) === undefined) this.db.run("UPDATE inbox_incarnations SET inbox = ? WHERE house = ? AND inbox = ?", [to, house, from]);
        else this.db.run("DELETE FROM inbox_incarnations WHERE house = ? AND inbox = ?", [house, from]);
      }
      this.db.run("UPDATE inbox_events SET inbox = ? WHERE house = ? AND inbox = ?", [to, house, from]);
      for (const table of ["messages", "chat_refs", "chat_messages"]) {
        this.db.run(`UPDATE ${table} SET ref = ? || substr(ref, ?) WHERE house = ? AND substr(ref, 1, ?) = ?`, [prefix(to), prefix(from).length + 1, house, prefix(from).length, prefix(from)]);
      }
      this.db.run("UPDATE messages SET meta = replace(meta, ?, ?) WHERE house = ? AND meta IS NOT NULL AND instr(meta, ?) > 0", [`"inbox":"${from}"`, `"inbox":"${to}"`, house, `"inbox":"${from}"`]);
      this.db.run("UPDATE chat_ids SET value = ? WHERE house = ? AND kind = 'person' AND value = ?", [`inbox:${to}`, house, `inbox:${from}`]);
    })();
  }

  /**
   * Suppresses what this database holds of one inbox (`suppress`, a shape at a time): its events, the chat records of
   * its posts, the messages queued or given to bots from it, its polling state. Its rows only, selected in SQL (by
   * workspace and inbox; by the ref prefix `house-inbox:<inbox>:` for posts and messages), a page at a time; the search
   * indexes updated for those rows only (the old entry out, the new one in). Ids, refs and times never change. Run it
   * inside `transaction` (the upgrade's state migration).
   */
  suppressInbox(house: string, inbox: string, suppress: InboxSuppression, page = 500): SuppressedRows {
    const counts: SuppressedRows = { events: 0, records: 0, messages: 0 };
    // Refs of this inbox: `house-inbox:<inbox>:` up to (not including) `house-inbox:<inbox>;`, the index's own range.
    const [low, high] = [`house-inbox:${inbox}:`, `house-inbox:${inbox};`];
    type Event = StoredEventRow & { id: number };
    for (let after = 0; ;) {
      const rows = this.db.query<Event, [string, string, number, number]>("SELECT id, inbox_title, title, text, metadata, url FROM inbox_events WHERE house = ? AND inbox = ? AND id > ? ORDER BY id LIMIT ?").all(house, inbox, after, page);
      if (rows.length === 0) break;
      for (const row of rows) {
        const next = suppress.event(row);
        // The search entry of this row only: the old one out, the new one in (no trigger does it on an update). An
        // external-content FTS entry is removed by the text it was indexed with: the row's current one, read above, so
        // the index must always follow the row in the same step (anything that changes indexed text updates it too).
        this.db.run("INSERT INTO inbox_event_search (inbox_event_search, rowid, title, text, metadata) VALUES ('delete', ?, ?, ?, ?)", [row.id, row.title, row.text, row.metadata]);
        this.db.run("UPDATE inbox_events SET inbox_title = ?, title = ?, text = ?, metadata = ?, url = ? WHERE id = ?", [next.inbox_title, next.title, next.text, next.metadata, next.url, row.id]);
        this.db.run("INSERT INTO inbox_event_search (rowid, title, text, metadata) VALUES (?, ?, ?, ?)", [row.id, next.title, next.text, next.metadata]);
        counts.events++;
      }
      after = rows.at(-1)!.id;
    }
    // Its posts' records, a page of refs at a time (by the refs' own index, from the last ref read; a post has one ref of
    // its inbox's). The chat search follows by its own trigger (on an update of the text).
    for (let after = low; ;) {
      const refs = this.db.query<{ ref: string; record: number }, [string, string, string, number]>("SELECT ref, record FROM chat_refs WHERE house = ? AND ref >= ? AND ref < ? ORDER BY ref LIMIT ?").all(house, after, high, page + 1);
      const more = refs.length > page;
      for (const { record } of refs.slice(0, page)) {
        const row = this.db.query<StoredRecordRow, [number]>("SELECT text, excerpt, facts FROM chat_messages WHERE id = ?").get(record);
        if (!row) continue;
        const next = suppress.record(row);
        this.db.run("UPDATE chat_messages SET text = ?, excerpt = ?, facts = ? WHERE id = ?", [next.text, next.excerpt, next.facts, record]);
        counts.records++;
      }
      if (!more) break;
      after = refs[page]!.ref;
    }
    for (let after = 0; ;) {
      const rows = this.db.query<StoredMessageRow & { id: number }, [string, string, string, number, number]>("SELECT id, text, meta FROM messages WHERE house = ? AND ref >= ? AND ref < ? AND id > ? ORDER BY id LIMIT ?").all(house, low, high, after, page);
      if (rows.length === 0) break;
      for (const row of rows) {
        const next = suppress.message(row);
        this.db.run("UPDATE messages SET text = ?, meta = ? WHERE id = ?", [next.text, next.meta, row.id]);
        counts.messages++;
      }
      after = rows.at(-1)!.id;
    }
    const state = this.get(`house.inboxes.v1.${house}/${inbox}`);
    if (state !== undefined) this.set(`house.inboxes.v1.${house}/${inbox}`, suppress.state(state));
    return counts;
  }

  inboxArchive(house: string, inbox: string): { kind: string; title: string } | undefined {
    return this.db.query<{ kind: string; title: string }, [string, string]>("SELECT source AS kind, inbox_title AS title FROM inbox_events WHERE house = ? AND inbox = ? ORDER BY id DESC LIMIT 1").get(house, inbox) ?? undefined;
  }

  inboxesKept(): { house: string; inbox: string }[] {
    const pairs = new Map<string, { house: string; inbox: string }>();
    const add = (house: string, inbox: string) => pairs.set(JSON.stringify([house, inbox]), { house, inbox });
    for (const { house, inbox } of this.db.query<{ house: string; inbox: string }, []>("SELECT DISTINCT house, inbox FROM inbox_events").all()) add(house, inbox);
    // Each inbox once, as SQL tells them apart (`house-inbox:<inbox>:…`): never every ref read into memory.
    for (const table of ["chat_refs", "messages"]) {
      const inboxes = this.db.query<{ house: string; inbox: string }, []>(`SELECT DISTINCT house, substr(rest, 1, instr(rest, ':') - 1) AS inbox
        FROM (SELECT house, substr(ref, 13) AS rest FROM ${table} WHERE ref >= 'house-inbox:' AND ref < 'house-inbox;') WHERE instr(rest, ':') > 1`).all();
      for (const { house, inbox } of inboxes) add(house, inbox);
    }
    for (const key of this.keysWithPrefix("house.inboxes.v1.")) { const [house, inbox] = key.slice("house.inboxes.v1.".length).split("/"); if (house && inbox) add(house, inbox); }
    return [...pairs.values()];
  }

  transaction<T>(work: () => T): T {
    return this.commits.run(work, "deferred");
  }

  /** The rows whose key starts with `prefix` (matched as text, never as a pattern), in key order, bounded (`KeyListing`). */
  entriesWithPrefix(prefix: string, limit: number, maxChars: number): { rows: { key: string; value: string }[]; tooLarge: boolean } {
    const rows: { key: string; value: string }[] = [];
    let chars = 0;
    for (const row of this.db.query<{ key: string; value: string }, [number, string, number]>("SELECT key, value FROM state WHERE substr(key, 1, ?) = ? ORDER BY key LIMIT ?").iterate(prefix.length, prefix, limit)) {
      chars += row.key.length + row.value.length;
      if (chars > maxChars) return { rows, tooLarge: true };
      rows.push({ key: row.key, value: row.value });
    }
    return { rows, tooLarge: false };
  }

  keysWithPrefix(prefix: string): string[] {
    return this.db.query<{ key: string }, [number, string]>("SELECT key FROM state WHERE substr(key, 1, ?) = ? ORDER BY key").all(prefix.length, prefix).map((row) => row.key);
  }

  addSession(hash: string, expires: number): void {
    this.db.run("INSERT OR REPLACE INTO web_sessions (hash, expires) VALUES (?, ?)", [hash, expires]);
  }

  sessionExpiry(hash: string): number | undefined {
    return this.db.query<{ expires: number }, [string]>("SELECT expires FROM web_sessions WHERE hash = ?").get(hash)?.expires;
  }

  removeSession(hash: string): void {
    this.db.run("DELETE FROM web_sessions WHERE hash = ?", [hash]);
  }

  pruneSessions(now: number): void {
    this.db.run("DELETE FROM web_sessions WHERE expires <= ?", [now]);
  }

  close(): void {
    this.db.close();
  }
}
