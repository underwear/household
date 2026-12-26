import type { Database } from "bun:sqlite";
import type { External, SenderRef } from "../core/channel";
import type { IdKind } from "../core/ids";
import type { ChannelFacts, ChatSender } from "../core/message";
import { CORE_OWNER, newerDatabase, type MigrationRegistry, type OwnerMigration, type OwnerMigrations, type OwnerProblem, type StepDatabase } from "./migration-registry";

/*
 * Frozen copies of what the history's steps called in core (core/channels `parsePlaceKey`, core/ids `makeId` and
 * `parseId`) as they were then: pinned with the history, so a change to core's never changes what a past step does.
 */

const PREFIX = { message: "m", person: "p", channel: "c" } as const;

const ID = /^([mpc])([1-9]\d{0,14})$/;

const makeId = (kind: keyof typeof PREFIX, seq: number) => `${PREFIX[kind]}${seq}`;

function parseId(value: string): { kind: keyof typeof PREFIX; seq: number } | undefined {
  const match = ID.exec(value);
  if (!match) return undefined;
  const kind = (Object.keys(PREFIX) as (keyof typeof PREFIX)[]).find((candidate) => PREFIX[candidate] === match[1])!;
  return { kind, seq: Number(match[2]) };
}

function parsePlaceKey(key: string | undefined): { channel: string; pet?: string; topic?: string } | undefined {
  const at = key?.indexOf("@") ?? -1;
  if (key === undefined || at < 0) return undefined;
  const [what, channel] = [key.slice(0, at), key.slice(at + 1)];
  if (what === "inbox") return { channel };
  if (what.startsWith("topic:") && what.length > 6) return { channel, topic: what.slice(6) };
  return what.startsWith("pet:") ? { channel, pet: what.slice(4) } : undefined;
}

/** The house's number for `value` among its channels, places or people, minted if it has none yet. */
export function mint(db: Database, house: string, kind: Exclude<IdKind, "message"> | "place", value: string): number {
  // Places had ids from C1 to K2 (migration 7, `c<n>` in a namespace of their own); migration 13 took them back.
  const known = db.query<{ seq: number }, [string, string, string]>("SELECT seq FROM chat_ids WHERE house = ? AND kind = ? AND value = ?").get(house, kind, value);
  if (known) return known.seq;
  const { seq } = db.query<{ seq: number }, [string, string]>("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM chat_ids WHERE house = ? AND kind = ?").get(house, kind)!;
  db.run("INSERT INTO chat_ids (house, kind, seq, value) VALUES (?, ?, ?, ?)", [house, kind, seq, value]);
  return seq;
}

/**
 * The house a bot's chat belongs to: the one whose records have the chat's refs or, failing that, the one house
 * with a pet of that name (the pet the thread was made for).
 */
function houseOf(db: Database, chat: string, pet: string): string | undefined {
  const byRef = db.query<{ house: string }, [string]>("SELECT house FROM chat_refs WHERE ref GLOB ? LIMIT 1").get(`${chat}.*`);
  if (byRef) return byRef.house;
  const byPet = db
    .query<{ house: string }, [string, string]>("SELECT house FROM messages WHERE pet = ? UNION SELECT house FROM chat_messages WHERE pet = ?")
    .all(pet, pet);
  return byPet.length === 1 ? byPet[0]!.house : undefined;
}

/**
 * Places and people get Household's ids (C1). Records name places by id (a pet's place was its name; none, the
 * inbox); a Telegram thread, kept by its place, moves to that place's id, so it stays the pet's thread. Queued messages have an old-style header that is not
 * shown any more: they fail as interrupted, so the person is asked to write again.
 */
function placeAndPersonIds(db: Database): void {
  db.run(`CREATE TABLE chat_ids (house TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (house, kind, seq));
    CREATE UNIQUE INDEX chat_ids_by_value ON chat_ids (house, kind, value);`);
  const keyOf = (place: string | null) => (place === null ? "inbox" : `pet:${place}`);
  // In order, so places are numbered as they first appeared.
  const records = db.query<{ house: string; seq: number; place: string | null }, []>("SELECT house, seq, place FROM chat_messages ORDER BY house, seq").all();
  for (const { house, seq, place } of records) {
    const id = `c${mint(db, house, "place", keyOf(place))}`;
    db.run("UPDATE chat_messages SET place = ? WHERE house = ? AND seq = ?", [id, house, seq]);
  }
  const threads = db.query<{ key: string; value: string }, []>("SELECT key, value FROM state WHERE key GLOB 'telegram.*.thread.*'").all();
  for (const { key, value: thread } of threads) {
    const [chat, pet] = key.split(".thread.") as [string, string];
    const house = houseOf(db, chat, pet);
    if (house === undefined) continue; // no telling whose: a thread is made again if needed
    const id = `c${mint(db, house, "place", `pet:${pet}`)}`;
    db.run("DELETE FROM state WHERE key = ?", [key]);
    db.run("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", [`${chat}.thread.${id}`, thread]);
    db.run("UPDATE state SET value = ? WHERE key = ?", [id, `${chat}.place.${thread}`]);
  }
  db.run("UPDATE messages SET status = 'delivered' WHERE status = 'received' AND meta IS NOT NULL");
}

/** The search index over records' text, keyed by their `id`, kept up to date by triggers (H1). */
const CHAT_SEARCH = `CREATE VIRTUAL TABLE chat_search USING fts5(text, content = 'chat_messages', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER chat_search_add AFTER INSERT ON chat_messages BEGIN
    INSERT INTO chat_search (rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER chat_search_remove AFTER DELETE ON chat_messages BEGIN
    INSERT INTO chat_search (chat_search, rowid, text) VALUES ('delete', old.id, old.text);
  END;
  CREATE TRIGGER chat_search_change AFTER UPDATE OF text ON chat_messages BEGIN
    INSERT INTO chat_search (chat_search, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO chat_search (rowid, text) VALUES (new.id, new.text);
  END;
  INSERT INTO chat_search (chat_search) VALUES ('rebuild');`;

/**
 * Records get a key of their own, `id`, that the search index is linked by (the implicit rowid it had may change
 * on VACUUM), and senders of records older than M4.1 get their ref (so their person id) from the queued
 * message's meta, where it has one: an old envelope's `from.ref`, a header's `from.id`.
 */
function recordKeysAndSenders(db: Database): void {
  db.run(`DROP TABLE chat_search;
    CREATE TABLE chat_records (
      id INTEGER PRIMARY KEY,
      house TEXT NOT NULL, seq INTEGER NOT NULL, ref TEXT NOT NULL, place TEXT, pet TEXT NOT NULL, sender TEXT NOT NULL, excerpt TEXT NOT NULL,
      created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), text TEXT, resolved INTEGER NOT NULL DEFAULT 0, relayed INTEGER NOT NULL DEFAULT 0,
      UNIQUE (house, seq));
    INSERT INTO chat_records (house, seq, ref, place, pet, sender, excerpt, created, text, resolved, relayed)
      SELECT house, seq, ref, place, pet, sender, excerpt, created, text, resolved, relayed FROM chat_messages ORDER BY house, seq;
    DROP TABLE chat_messages;
    ALTER TABLE chat_records RENAME TO chat_messages;`);
  const nameless = db
    .query<{ house: string; seq: number; name: string | null }, []>(
      "SELECT house, seq, json_extract(sender, '$.name') AS name FROM chat_messages WHERE json_extract(sender, '$.kind') = 'person' AND COALESCE(json_extract(sender, '$.ref'), '') = ''",
    )
    .all();
  for (const { house, seq, name } of nameless) {
    const metas = db
      .query<{ meta: string }, [string, number]>(
        `SELECT messages.meta FROM chat_refs JOIN messages ON messages.house = chat_refs.house AND messages.ref = chat_refs.ref
          WHERE chat_refs.house = ? AND chat_refs.seq = ? AND messages.origin = 'chat' AND messages.meta IS NOT NULL ORDER BY messages.id`,
      )
      .all(house, seq);
    for (const { meta } of metas) {
      const from = (JSON.parse(meta) as { from?: { ref?: string; id?: string; name?: string } }).from ?? {};
      const person = from.id === undefined ? undefined : parseId(from.id);
      const ref =
        from.ref ??
        (person?.kind === "person"
          ? db.query<{ value: string }, [string, number]>("SELECT value FROM chat_ids WHERE house = ? AND kind = 'person' AND seq = ?").get(house, person.seq)?.value
          : undefined);
      if (!ref) continue;
      const sender: ChatSender = { kind: "person", ref: ref as SenderRef, name: name || from.name || "" };
      db.run("UPDATE chat_messages SET sender = ? WHERE house = ? AND seq = ?", [JSON.stringify(sender), house, seq]);
      break;
    }
  }
  db.run(CHAT_SEARCH);
}

/** The most a record's `channel` takes (JSON, bytes): more is not kept (today's adapter never comes near it). */
const CHANNEL_MAX = 4096;

/** A header's `channel` as it was before K2: no id or audience, maybe no name, all the channel's facts in `meta`. */
type OldChannel = { kind: string; name?: string; meta?: External };

/** A record's header `channel` as migration 11 kept it: null for none, or for one too big to keep. */
function channelColumn(channel: OldChannel | undefined): string | null {
  const json = channel ? JSON.stringify(channel) : null;
  return json !== null && Buffer.byteLength(json) <= CHANNEL_MAX ? json : null;
}

/**
 * A record's channel facts as the column `facts` keeps them: null for none. Over CHANNEL_MAX, what is only kept
 * goes first; the shown part, if that is still too big.
 */
export function factsColumn(facts: ChannelFacts | undefined): string | null {
  const fits = (value: ChannelFacts) => {
    const json = JSON.stringify(value);
    return Object.keys(value).length > 0 && Buffer.byteLength(json) <= CHANNEL_MAX ? json : null;
  };
  if (!facts) return null;
  const { shown, kept } = facts;
  return fits({ ...(shown ? { shown } : {}), ...(kept ? { kept } : {}) }) ?? (shown ? fits({ shown }) : null);
}

type QueuedMeta = { event?: unknown; channel?: OldChannel | string; external?: External; forwarded?: { name: string; external?: External } };

/**
 * What a queued message's meta, a header or an old envelope of M3.1, says of its channel (as a header has it);
 * nothing when it cannot be read.
 */
function channelOf(meta: string): OldChannel | undefined {
  let parsed: QueuedMeta;
  try {
    parsed = JSON.parse(meta) as QueuedMeta;
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  if (parsed.event !== undefined) return typeof parsed.channel === "object" && parsed.channel !== null ? parsed.channel : undefined;
  if (typeof parsed.channel !== "string") return undefined;
  const { forwarded } = parsed;
  // The move C1 made live: who a forward is from goes into the channel's facts, as `forward`.
  const facts = { ...parsed.external, ...(forwarded ? { forward: { name: forwarded.name, ...forwarded.external } } : {}) };
  return { kind: parsed.channel, ...(Object.keys(facts).length > 0 ? { meta: facts } : {}) };
}

/**
 * A person's records keep their header's `channel` (H1.1), so the pets' history shows what the header did (who a
 * forward is from). Records so far get it from the newest queued message of theirs with meta (an edit's wins);
 * none for records the queue kept no meta of.
 */
function recordChannels(db: Database): void {
  db.run("ALTER TABLE chat_messages ADD COLUMN channel TEXT");
  const metas = db
    .query<{ id: number; meta: string | null }, []>(
      `SELECT chat_messages.id, (SELECT messages.meta FROM chat_refs JOIN messages ON messages.house = chat_refs.house AND messages.ref = chat_refs.ref
          WHERE chat_refs.house = chat_messages.house AND chat_refs.seq = chat_messages.seq AND messages.origin = 'chat' AND messages.status != 'rejected'
            AND messages.meta IS NOT NULL ORDER BY messages.id DESC LIMIT 1) AS meta
        FROM chat_messages WHERE json_extract(sender, '$.kind') = 'person'`,
    )
    .all();
  for (const { id, meta } of metas) {
    const channel = meta === null ? null : channelColumn(channelOf(meta));
    if (channel !== null) db.run("UPDATE chat_messages SET channel = ? WHERE id = ?", [channel, id]);
  }
}

/**
 * What a Telegram message's facts showed the pet once K2 split them (the adapter's split since, `updates.ts`):
 * its sender's username, and who a forward is from (name, username, date). Telegram's numbers (message,
 * thread, user, chat ids) are kept only. Records until then are all Telegram's.
 */
function shownOf(meta: External | undefined): External | undefined {
  if (!meta) return undefined;
  const pick = (from: External, keys: string[]) => Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]!])) as External;
  const forward = meta.forward && typeof meta.forward === "object" && !Array.isArray(meta.forward) ? pick(meta.forward, ["name", "username", "date"]) : undefined;
  const shown: External = { ...pick(meta, ["username"]), ...(forward ? { forward } : {}) };
  return Object.keys(shown).length > 0 ? shown : undefined;
}

/** Where the house's pre-K2 message numbers end: every channel counts on from there (`SqliteStore.remember`). */
export const floorKey = (house: string) => `chat.message-floor.${house}`;

/**
 * Per-pet journals; pets see channels, not places (K2). A place is known by its key from now on (`pet:<name>@<channel
 * key>`, `inbox@<channel key>`), not by an id: everything that held a place id holds its key (records, queued
 * messages, the Telegram thread keys and their places, where each pet was last written to), so a thread stays its
 * pet's. A place or record that names no channel (a key from before K1) stops the migration: such a database
 * needs K1's rollout first. Channels get Household's ids, minted in the order their places were (a house's first channel
 * is `c1`, as its first place was). A message's id is per channel from now on (`m<n>` in each); records keep their
 * numbers, which were per house, and every channel counts on from the house's last one, so an old id is never
 * given again. Refs and journals name a record by its own key. Every record but Household's own goes into the
 * journal of its pet, the one whose conversation it was; records of no pet (the inbox before C1) were no pet's to
 * see, and stay so. A person's record keeps its channel facts, split into shown and kept. A message still queued
 * fails as interrupted (its header has a place, no channel id): the person is asked to write again.
 */
function journalsAndChannels(db: Database): void {
  const keyOfPlace = new Map<string, string>();
  const places = db.query<{ house: string; seq: number; value: string }, []>("SELECT house, seq, value FROM chat_ids WHERE kind = 'place' ORDER BY house, seq").all();
  for (const { house, seq, value } of places) {
    keyOfPlace.set(`${house}/c${seq}`, value);
    const at = parsePlaceKey(value);
    if (!at) throw new Error(`workspace ${house}: place c${seq} (${value}) names no channel: run K1 (channels) on this database first`);
    mint(db, house, "channel", at.channel);
  }
  const channelIdOf = (house: string, key: string | undefined) => {
    const at = parsePlaceKey(key);
    return at ? makeId("channel", mint(db, house, "channel", at.channel)) : undefined;
  };
  const records = db.query<{ id: number; house: string; seq: number; place: string | null; channel: string | null }, []>("SELECT id, house, seq, place, channel FROM chat_messages").all();
  const moved = records.map((record) => {
    const key = record.place === null ? undefined : keyOfPlace.get(`${record.house}/${record.place}`);
    const channel = channelIdOf(record.house, key);
    if (channel === undefined) {
      throw new Error(`workspace ${record.house}: message m${record.seq} is in place ${record.place ?? "none"} (${key ?? "no key"}), which names no channel: run K1 (channels) on this database first`);
    }
    const old = record.channel === null ? undefined : (JSON.parse(record.channel) as OldChannel);
    const facts = old?.meta && Object.keys(old.meta).length > 0 ? { ...(shownOf(old.meta) ? { shown: shownOf(old.meta) } : {}), kept: old.meta } : undefined;
    return { id: record.id, place: key!, channel, facts: factsColumn(facts) };
  });
  const floors = db.query<{ house: string; seq: number }, []>("SELECT house, MAX(seq) AS seq FROM chat_messages GROUP BY house").all();
  for (const { house, seq } of floors) db.run("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", [floorKey(house), String(seq)]);
  db.run(`DROP TABLE chat_search;
    CREATE TABLE chat_records (
      id INTEGER PRIMARY KEY,
      house TEXT NOT NULL, channel_id TEXT, seq INTEGER NOT NULL, ref TEXT NOT NULL, place TEXT NOT NULL, pet TEXT NOT NULL, sender TEXT NOT NULL, excerpt TEXT NOT NULL,
      created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), text TEXT, resolved INTEGER NOT NULL DEFAULT 0, relayed INTEGER NOT NULL DEFAULT 0,
      facts TEXT, UNIQUE (house, channel_id, seq));
    INSERT INTO chat_records (id, house, seq, ref, place, pet, sender, excerpt, created, text, resolved, relayed)
      SELECT id, house, seq, ref, '', pet, sender, excerpt, created, text, resolved, relayed FROM chat_messages;
    CREATE TABLE chat_record_refs (house TEXT NOT NULL, ref TEXT NOT NULL, record INTEGER NOT NULL, PRIMARY KEY (house, ref));
    INSERT INTO chat_record_refs (house, ref, record) SELECT chat_refs.house, chat_refs.ref, chat_messages.id FROM chat_refs JOIN chat_messages USING (house, seq);
    DROP TABLE chat_refs;
    DROP TABLE chat_messages;
    ALTER TABLE chat_records RENAME TO chat_messages;
    ALTER TABLE chat_record_refs RENAME TO chat_refs;
    CREATE INDEX chat_refs_by_record ON chat_refs (record);
    CREATE TABLE chat_journal (house TEXT NOT NULL, pet TEXT NOT NULL, record INTEGER NOT NULL, PRIMARY KEY (house, pet, record));
    CREATE INDEX chat_journal_by_record ON chat_journal (record);
    INSERT INTO chat_journal (house, pet, record) SELECT house, pet, id FROM chat_messages WHERE pet != '' AND json_extract(sender, '$.kind') != 'household';
    ALTER TABLE messages ADD COLUMN place TEXT;
    ALTER TABLE messages ADD COLUMN facts TEXT;`);
  for (const { id, place, channel, facts } of moved) db.run("UPDATE chat_messages SET place = ?, channel_id = ?, facts = ? WHERE id = ?", [place, channel, facts, id]);
  db.run(CHAT_SEARCH);
  // Queued messages: the place their header named, by key; those not given to the pet yet fail as interrupted.
  const queued = db.query<{ id: number; house: string; meta: string }, []>("SELECT id, house, meta FROM messages WHERE meta IS NOT NULL").all();
  for (const { id, house, meta } of queued) {
    let place: unknown;
    try {
      place = (JSON.parse(meta) as { place?: { id?: unknown } } | null)?.place?.id;
    } catch {
      continue; // unreadable: no place to tell
    }
    const key = typeof place === "string" ? keyOfPlace.get(`${house}/${place}`) : undefined;
    if (key !== undefined) db.run("UPDATE messages SET place = ? WHERE id = ?", [key, id]);
  }
  db.run("UPDATE messages SET status = 'delivered' WHERE status = 'received' AND meta IS NOT NULL");
  // The Telegram threads, by place key: a thread's chat is in its key and in its place's key, so no guessing whose.
  const owner = (chat: string, id: string) => {
    const keys = places.filter(({ seq, value }) => `c${seq}` === id && parsePlaceKey(value)?.channel.endsWith(`:${chat}`)).map(({ value }) => value);
    return keys.length === 1 ? keys[0] : undefined;
  };
  const threads = db.query<{ key: string; value: string }, []>("SELECT key, value FROM state WHERE key GLOB 'telegram.*.thread.c*'").all();
  for (const { key, value } of threads) {
    const [prefix, id] = key.split(".thread.") as [string, string];
    const placeKey = owner(prefix.split(".").at(-1)!, id);
    db.run("DELETE FROM state WHERE key = ?", [key]);
    if (placeKey !== undefined) db.run("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", [`${prefix}.thread.${placeKey}`, value]);
  }
  const placesOfThreads = db.query<{ key: string; value: string }, []>("SELECT key, value FROM state WHERE key GLOB 'telegram.*.place.*'").all();
  for (const { key, value } of placesOfThreads) {
    const placeKey = owner(key.split(".place.")[0]!.split(".").at(-1)!, value);
    if (placeKey === undefined) db.run("DELETE FROM state WHERE key = ?", [key]);
    else db.run("UPDATE state SET value = ? WHERE key = ?", [placeKey, key]);
  }
  const lastPlaces = db.query<{ key: string; value: string }, []>("SELECT key, value FROM state WHERE key GLOB 'chat.last-place.*'").all();
  for (const { key, value } of lastPlaces) {
    const placeKey = keyOfPlace.get(`${key.slice("chat.last-place.".length).split("/")[0]}/${value}`);
    if (placeKey === undefined) db.run("DELETE FROM state WHERE key = ?", [key]);
    else db.run("UPDATE state SET value = ? WHERE key = ?", [placeKey, key]);
  }
  db.run("DELETE FROM chat_ids WHERE kind = 'place'");
}

/** Schema changes in order; `PRAGMA user_version` says how many a database has had. Append only. */
const MIGRATIONS: (string | ((db: Database) => void))[] = [
  `CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    house TEXT NOT NULL, pet TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL, ref TEXT,
    created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), updated TEXT);
  CREATE INDEX IF NOT EXISTS messages_by_pet ON messages (house, pet, status);
  CREATE INDEX IF NOT EXISTS messages_by_ref ON messages (house, ref);
  CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  `ALTER TABLE messages ADD COLUMN edits TEXT;
  CREATE INDEX messages_by_edits ON messages (house, edits);`,
  // Who sent it, from where, and the channel's facts (JSON), so a redelivered message has the same envelope.
  `ALTER TABLE messages ADD COLUMN meta TEXT;`,
  // Every message of a house's chat (the person's, pets', Household's), so pets can name it and react to it.
  `CREATE TABLE chat (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    house TEXT NOT NULL, ref TEXT NOT NULL, place TEXT, author TEXT NOT NULL, excerpt TEXT NOT NULL,
    created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')));
  CREATE UNIQUE INDEX chat_by_ref ON chat (house, ref);`,
  // Ids per house (m1, m2, … in each), every piece's ref, whose conversation, a sender. Ids given so far stay.
  `CREATE TABLE chat_messages (
    house TEXT NOT NULL, seq INTEGER NOT NULL, ref TEXT NOT NULL, place TEXT, pet TEXT NOT NULL, sender TEXT NOT NULL,
    excerpt TEXT NOT NULL, created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), PRIMARY KEY (house, seq));
  CREATE TABLE chat_refs (house TEXT NOT NULL, ref TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (house, ref));
  CREATE INDEX chat_refs_by_seq ON chat_refs (house, seq);
  INSERT INTO chat_messages (house, seq, ref, place, pet, sender, excerpt, created)
    SELECT house, id, ref, place, COALESCE(place, ''),
      CASE author WHEN 'pet' THEN json_object('kind', 'pet', 'name', place) WHEN 'household' THEN json_object('kind', 'household')
        ELSE json_object('kind', 'person', 'ref', '', 'name', '') END,
      excerpt, created FROM chat;
  INSERT INTO chat_refs (house, ref, seq) SELECT house, ref, id FROM chat;
  DROP TABLE chat;`,
  // A Telegram thread's place was kept under `.pet.` before M3's review fixes: threads made then read as the inbox.
  `UPDATE OR IGNORE state SET key = replace(key, '.pet.', '.place.') WHERE key GLOB 'telegram.*.pet.*';
  DELETE FROM state WHERE key GLOB 'telegram.*.pet.*';`,
  placeAndPersonIds,
  // A message's whole text (records before have none), and whether its choices are made (C2).
  `ALTER TABLE chat_messages ADD COLUMN text TEXT;
  ALTER TABLE chat_messages ADD COLUMN resolved INTEGER NOT NULL DEFAULT 0;`,
  // The pets' history (H1): whether a message was relayed; the person's text where only the queue has it (its
  // newest version: an edit's ref is the record's too); a full-text index of every record's text, kept by triggers.
  `ALTER TABLE chat_messages ADD COLUMN relayed INTEGER NOT NULL DEFAULT 0;
  CREATE TEMP VIEW queued AS SELECT chat_refs.house, chat_refs.seq, messages.id, messages.text, messages.meta
    FROM chat_refs JOIN messages ON messages.house = chat_refs.house AND messages.ref = chat_refs.ref
    WHERE messages.origin = 'chat' AND messages.status != 'rejected';
  UPDATE chat_messages SET text = (SELECT text FROM queued WHERE queued.house = chat_messages.house AND queued.seq = chat_messages.seq ORDER BY id DESC LIMIT 1)
    WHERE text IS NULL AND json_extract(sender, '$.kind') = 'person';
  UPDATE chat_messages SET relayed = 1 WHERE EXISTS (SELECT 1 FROM queued WHERE queued.house = chat_messages.house AND queued.seq = chat_messages.seq
    AND json_extract(queued.meta, '$.event.relayed') = 1);
  DROP VIEW queued;
  CREATE VIRTUAL TABLE chat_search USING fts5(text, content = 'chat_messages', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER chat_search_add AFTER INSERT ON chat_messages BEGIN
    INSERT INTO chat_search (rowid, text) VALUES (new.rowid, new.text);
  END;
  CREATE TRIGGER chat_search_remove AFTER DELETE ON chat_messages BEGIN
    INSERT INTO chat_search (chat_search, rowid, text) VALUES ('delete', old.rowid, old.text);
  END;
  CREATE TRIGGER chat_search_change AFTER UPDATE OF text ON chat_messages BEGIN
    INSERT INTO chat_search (chat_search, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO chat_search (rowid, text) VALUES (new.rowid, new.text);
  END;
  INSERT INTO chat_search (chat_search) VALUES ('rebuild');`,
  recordKeysAndSenders,
  recordChannels,
  // The web UI's sessions (W1): a hash of the session id, and when it ends (ms since the epoch).
  `CREATE TABLE IF NOT EXISTS web_sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);`,
  journalsAndChannels,
  `CREATE TABLE cron_jobs (
    id TEXT PRIMARY KEY, house TEXT NOT NULL, pet TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL,
    at TEXT NOT NULL, cron TEXT, localAt TEXT, revision INTEGER NOT NULL, state TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
  CREATE INDEX cron_due ON cron_jobs(state,at);
  CREATE INDEX cron_pet ON cron_jobs(house,pet);
  CREATE TABLE cron_runs (
    id INTEGER PRIMARY KEY, job TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, scheduled TEXT NOT NULL,
    queued TEXT NOT NULL, message INTEGER NOT NULL UNIQUE, status TEXT NOT NULL, delivered TEXT, started TEXT, finished TEXT, result TEXT, error TEXT);
  CREATE INDEX cron_runs_job ON cron_runs(job,id);
  CREATE TABLE cron_events (id INTEGER PRIMARY KEY, job TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
  CREATE INDEX cron_events_job ON cron_events(job,id);
  CREATE TRIGGER cron_message_status AFTER UPDATE OF status ON messages
  WHEN NEW.origin='cron' AND OLD.status != NEW.status BEGIN
    UPDATE cron_runs SET status=NEW.status,
      delivered=CASE WHEN NEW.status='delivered' THEN strftime('%Y-%m-%dT%H:%M:%fZ') ELSE delivered END,
      finished=CASE WHEN NEW.status IN ('answered','failed') THEN strftime('%Y-%m-%dT%H:%M:%fZ') ELSE finished END
      WHERE message=NEW.id;
    INSERT INTO cron_events (job,at,kind,detail)
      SELECT job,strftime('%Y-%m-%dT%H:%M:%fZ'),NEW.status,'Message ' || NEW.id FROM cron_runs WHERE message=NEW.id;
  END;`,
  `CREATE TABLE pet_memory (
    id INTEGER PRIMARY KEY, house TEXT NOT NULL, pet TEXT NOT NULL, key TEXT NOT NULL,
    value TEXT, revision INTEGER NOT NULL, updated TEXT NOT NULL, actor TEXT NOT NULL, UNIQUE(house,pet,key));
  CREATE TABLE pet_memory_history (
    house TEXT NOT NULL, pet TEXT NOT NULL, key TEXT NOT NULL, value TEXT, revision INTEGER NOT NULL,
    updated TEXT NOT NULL, actor TEXT NOT NULL, PRIMARY KEY(house,pet,key,revision));
  CREATE VIRTUAL TABLE pet_memory_search USING fts5(key,value,content='pet_memory',content_rowid='id',tokenize='unicode61');
  CREATE TRIGGER memory_insert AFTER INSERT ON pet_memory BEGIN
    INSERT INTO pet_memory_search(rowid,key,value) VALUES(new.id,new.key,new.value);
  END;
  CREATE TRIGGER memory_update AFTER UPDATE ON pet_memory BEGIN
    INSERT INTO pet_memory_search(pet_memory_search,rowid,key,value) VALUES('delete',old.id,old.key,old.value);
    INSERT INTO pet_memory_search(rowid,key,value) VALUES(new.id,new.key,new.value);
  END;
  CREATE TRIGGER memory_delete AFTER DELETE ON pet_memory BEGIN
    INSERT INTO pet_memory_search(pet_memory_search,rowid,key,value) VALUES('delete',old.id,old.key,old.value);
  END;`,
  // The files a message came with (JSON, `Attachment[]`), and what Household made of each: kept, so a message
  // queued over a restart is fetched, or shown, the same.
  `ALTER TABLE messages ADD COLUMN attachments TEXT;`,
  `ALTER TABLE chat_messages ADD COLUMN outgoing TEXT;`,
  `CREATE TABLE inbox_events (
    id INTEGER PRIMARY KEY, house TEXT NOT NULL, inbox TEXT NOT NULL, event_id TEXT NOT NULL,
    inbox_title TEXT NOT NULL, source TEXT NOT NULL, channel TEXT NOT NULL, delivery TEXT NOT NULL,
    title TEXT NOT NULL, text TEXT NOT NULL, metadata TEXT NOT NULL, url TEXT,
    received INTEGER NOT NULL, occurred INTEGER, UNIQUE(house,inbox,event_id));
  CREATE INDEX inbox_events_received ON inbox_events(house,received,id);
  CREATE INDEX inbox_events_occurred ON inbox_events(house,occurred,id);
  CREATE INDEX inbox_events_source ON inbox_events(house,inbox,id);
  CREATE TABLE inbox_event_pets (event INTEGER NOT NULL REFERENCES inbox_events(id), pet TEXT NOT NULL, PRIMARY KEY(event,pet));
  CREATE INDEX inbox_event_pet ON inbox_event_pets(pet,event);
  CREATE VIRTUAL TABLE inbox_event_search USING fts5(title,text,metadata,content='inbox_events',content_rowid='id',tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER inbox_event_insert AFTER INSERT ON inbox_events BEGIN
    INSERT INTO inbox_event_search(rowid,title,text,metadata) VALUES(new.id,new.title,new.text,new.metadata);
  END;
  CREATE TRIGGER inbox_event_delete AFTER DELETE ON inbox_events BEGIN
    INSERT INTO inbox_event_search(inbox_event_search,rowid,title,text,metadata) VALUES('delete',old.id,old.title,old.text,old.metadata);
    DELETE FROM inbox_event_pets WHERE event=old.id;
  END;`,
  // WhatsApp connections: each one's linked-device keys (\`auth\`, named by the connection's current pairing) and
  // what Household has seen of the account, kept so bots can read chats WhatsApp gives no API to fetch again.
  `CREATE TABLE whatsapp_auth (auth TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (auth, key));
  CREATE TABLE whatsapp_chats (connection TEXT NOT NULL, jid TEXT NOT NULL, name TEXT, last INTEGER, PRIMARY KEY (connection, jid));
  CREATE TABLE whatsapp_contacts (connection TEXT NOT NULL, jid TEXT NOT NULL, name TEXT, notify TEXT, phone TEXT, PRIMARY KEY (connection, jid));
  CREATE INDEX whatsapp_contacts_phone ON whatsapp_contacts(connection, phone);
  CREATE TABLE whatsapp_messages (
    connection TEXT NOT NULL, chat TEXT NOT NULL, id TEXT NOT NULL, sender TEXT, from_me INTEGER NOT NULL,
    at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, quoted TEXT, media TEXT, raw TEXT,
    edited INTEGER, deleted INTEGER, deleted_by TEXT, versions TEXT, placeholder INTEGER,
    PRIMARY KEY (connection, chat, id));
  CREATE INDEX whatsapp_messages_at ON whatsapp_messages(connection, chat, at);
  CREATE INDEX whatsapp_messages_recent ON whatsapp_messages(connection, at);
  CREATE TABLE whatsapp_files (connection TEXT NOT NULL, chat TEXT NOT NULL, id TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (connection, chat, id));
  -- Search finds a message by its current text and by every earlier version (versions: JSON, indexed as its texts).
  CREATE VIRTUAL TABLE whatsapp_message_search USING fts5(text,versions,content='whatsapp_messages',content_rowid='rowid',tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER whatsapp_message_insert AFTER INSERT ON whatsapp_messages BEGIN
    INSERT INTO whatsapp_message_search(rowid,text,versions) VALUES(new.rowid,new.text,(SELECT group_concat(value->>'text', ' ') FROM json_each(coalesce(new.versions,'[]'))));
  END;
  CREATE TRIGGER whatsapp_message_update AFTER UPDATE OF text, versions ON whatsapp_messages BEGIN
    INSERT INTO whatsapp_message_search(whatsapp_message_search,rowid,text,versions) VALUES('delete',old.rowid,old.text,(SELECT group_concat(value->>'text', ' ') FROM json_each(coalesce(old.versions,'[]'))));
    INSERT INTO whatsapp_message_search(rowid,text,versions) VALUES(new.rowid,new.text,(SELECT group_concat(value->>'text', ' ') FROM json_each(coalesce(new.versions,'[]'))));
  END;
  CREATE TRIGGER whatsapp_message_delete AFTER DELETE ON whatsapp_messages BEGIN
    INSERT INTO whatsapp_message_search(whatsapp_message_search,rowid,text,versions) VALUES('delete',old.rowid,old.text,(SELECT group_concat(value->>'text', ' ') FROM json_each(coalesce(old.versions,'[]'))));
  END;`,
  // Agents' incarnations (B6, D-37): a name is reused, an incarnation never. A bot gets one when first placed and a new
  // one when added again after a deletion; a sideworker one on spawn, bound to its parent's. At most one live per name.
  `CREATE TABLE incarnations (id TEXT PRIMARY KEY, house TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, parent TEXT,
    created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), retired TEXT);
  CREATE UNIQUE INDEX incarnations_live ON incarnations (house, name) WHERE retired IS NULL;
  CREATE INDEX incarnations_parent ON incarnations (parent);`,
  // Whose each home is (B6, D-37): the incarnation that owns the home under a name, recorded when it is placed or
  // edited, never inferred; a deletion takes only homes its incarnation (or its sideworkers') owns.
  `CREATE TABLE home_owners (house TEXT NOT NULL, name TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (house, name));`,
  // A dormant incarnation: a bot from before incarnations that the config no longer has (taken out by hand), its home
  // its own; revived when it is put back, retired when it is deleted. Neither live nor retired, it holds its name.
  `ALTER TABLE incarnations ADD COLUMN dormant INTEGER NOT NULL DEFAULT 0;`,
  // How a post shows now and what kind of Household record it is (W1): JSON, `PostLook`, recorded as Household changes
  // it through any channel; NULL as posted (and every record before W1). A bot's records in a channel, by the index.
  `ALTER TABLE chat_messages ADD COLUMN look TEXT;
  CREATE INDEX chat_messages_by_pet ON chat_messages (house, pet, channel_id, id);`,
  // Where each incarnation's chat history starts (W1): the newest chat record's key when it was made, so a name used
  // again never reads its predecessor's. Keys are never reused (no chat record is ever deleted; a test guards it), so
  // a floor never hides a later record. One made before: a name's only life 0 (no cut; the backfill's too). A name
  // with another life, retired, cannot tell its lives' records apart (a predecessor's post may be recorded after its
  // successor was made: times do not say whose a record is): every record so far is cut, the successor's own too.
  `ALTER TABLE incarnations ADD COLUMN history_floor INTEGER NOT NULL DEFAULT 0;
  UPDATE incarnations SET history_floor = (SELECT COALESCE(MAX(id), 0) FROM chat_messages)
    WHERE EXISTS (SELECT 1 FROM incarnations other WHERE other.house = incarnations.house AND other.name = incarnations.name
      AND other.id <> incarnations.id AND other.retired IS NOT NULL);`,
  // The end of the shared history (B14): from here on each owner's schema has its own list and version
  // (infra/migration-registry.ts), Household's own starting at 0 under `core`. Nothing is appended after this one.
  `CREATE TABLE IF NOT EXISTS owner_versions (owner TEXT PRIMARY KEY, version INTEGER NOT NULL);
  INSERT OR IGNORE INTO owner_versions (owner, version) VALUES ('core', 0);`,
];

/**
 * The shared history, frozen (contract §4.3): what `PRAGMA user_version` counts. A test pins each step's hash; a new
 * schema change goes into `CORE_MIGRATIONS`, never here.
 */
export const SCHEMA_HISTORY: readonly (string | ((db: Database) => void))[] = MIGRATIONS;

/** The schema version this code migrates databases to; a database with a newer one is not opened. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/** The key-value records core's first step moves into `agents` (their old home: the records' `state` table). */
export const LEGACY_AGENT_KEYS = { sideworkers: "sideworkers.v1", scouts: "scouts.runs.v1" } as const;
/** Where entries that could not become an agent's record are kept, as they were (`agentsFromRecords`). */
export const UNREADABLE_AGENTS_KEY = "agents.unreadable.v1";

/*
 * Frozen copies of core/agent-records.ts' projections as they were when the step below was written: a later change to
 * core's never changes what it did (test/infra/agent-records-migration.test.ts pins that they agree today).
 */
const frozenAmount = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const frozenText = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
type Entry = Record<string, unknown>;
const frozenSideworker = (worker: Entry) => ({
  state: worker.closing ? "closing" : worker.starting ? "starting" : "active", status: null,
  cpus: frozenAmount(worker.cpus), memoryMiB: frozenAmount(worker.memoryMiB),
  launch: worker.launch && typeof worker.launch === "object" ? JSON.stringify(worker.launch) : null,
});
const frozenScout = (run: Entry) => {
  const status = typeof run.status === "string" ? run.status : "cancelled";
  const definition = (run.definition && typeof run.definition === "object" ? run.definition : {}) as Entry;
  const resources = (definition.resources && typeof definition.resources === "object" ? definition.resources : {}) as Entry;
  const agent = frozenText(definition.agent), key = frozenText(definition.key);
  const launch = agent !== undefined && key !== undefined
    ? JSON.stringify(Object.fromEntries(Object.entries({ agent, key, model: frozenText(definition.model), reasoningEffort: frozenText(definition.reasoningEffort), mode: frozenText(definition.mode) }).filter(([, value]) => value !== undefined)))
    : null;
  return { state: run.cleanupPending ? "cleanup" : ["done", "failed", "cancelled"].includes(status) ? "ended" : "active", status, cpus: frozenAmount(resources.cpus), memoryMiB: frozenAmount(resources.memoryMiB), launch };
};

/**
 * Core's step 1 (B15): the spawned agents' records move out of the key-value records into the table `agents`, in one
 * transaction with the table made and core's version recorded (a crash leaves the database as it was; the next open
 * runs it again). Each entry keeps its order and becomes one row, its data exactly as it was. Set aside, as it was,
 * under `UNREADABLE_AGENTS_KEY` (`house doctor` says how many; `house migrate forget-unreadable` drops them): an entry
 * with no house or name (a scout run: id), a second entry for a sideworker's house and name or a scout run's id (the
 * first is moved), and a key's whole text when it is no JSON list.
 */
function agentsFromRecords(db: StepDatabase): undefined {
  db.run(`CREATE TABLE agents (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL UNIQUE,
    house TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('sideworker', 'scout')),
    parent TEXT,
    incarnation TEXT,
    parent_incarnation TEXT,
    created INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('starting', 'active', 'closing', 'cleanup', 'ended')),
    status TEXT,
    cpus INTEGER NOT NULL,
    memory_mib INTEGER NOT NULL,
    launch TEXT,
    data TEXT NOT NULL
  )`);
  db.run("CREATE INDEX agents_by_name ON agents (house, name)");
  const unreadable: { key: string; why: string; entry: unknown }[] = [];
  // Records that are no list (not JSON, or another value) are set aside whole, as their text: nothing of them moves.
  const read = (key: string): unknown[] => {
    const raw = db.query<{ value: string }>("SELECT value FROM state WHERE key = ?").get(key)?.value;
    if (raw === undefined) return [];
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    if (Array.isArray(parsed)) return parsed;
    unreadable.push({ key, why: "not a list", entry: raw });
    return [];
  };
  const insert = db.prepare("INSERT INTO agents (agent_id, house, name, role, parent, incarnation, parent_incarnation, created, state, status, cpus, memory_mib, launch, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  // A sideworker's own id, made here as the services make one (`agt-` and 24 hex digits; the history imports nothing).
  const sideworker = db.prepare("INSERT INTO agents (agent_id, house, name, role, parent, incarnation, parent_incarnation, created, state, status, cpus, memory_mib, launch, data) VALUES ('agt-' || lower(hex(randomblob(12))), ?, ?, 'sideworker', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  // A live sideworker incarnation under the name: never a bot's, never a retired or dormant one.
  const incarnation = db.prepare<{ id: string; parent: string | null }>("SELECT id, parent FROM incarnations WHERE house = ? AND name = ? AND role = 'sideworker' AND retired IS NULL AND dormant = 0");
  const own = (entry: unknown): entry is Entry => !!entry && typeof entry === "object" && !Array.isArray(entry);
  const seen = new Set<string>();
  for (const entry of read(LEGACY_AGENT_KEYS.sideworkers)) {
    if (!own(entry) || typeof entry.house !== "string" || typeof entry.name !== "string") { unreadable.push({ key: LEGACY_AGENT_KEYS.sideworkers, why: "no workspace or name", entry }); continue; }
    const at = JSON.stringify([entry.house, entry.name]);
    if (seen.has(at)) { unreadable.push({ key: LEGACY_AGENT_KEYS.sideworkers, why: "a second record for its name", entry }); continue; }
    seen.add(at);
    const live = incarnation.get(entry.house, entry.name);
    const envelope = frozenSideworker(entry);
    sideworker.run(entry.house, entry.name, frozenText(entry.parent) ?? null, live?.id ?? null, live?.parent ?? null,
      frozenAmount(entry.createdAt), envelope.state, envelope.status, envelope.cpus, envelope.memoryMiB, envelope.launch, JSON.stringify(entry));
  }
  const ids = new Set<string>();
  for (const entry of read(LEGACY_AGENT_KEYS.scouts)) {
    if (!own(entry) || typeof entry.house !== "string" || typeof entry.id !== "string") { unreadable.push({ key: LEGACY_AGENT_KEYS.scouts, why: "no workspace or id", entry }); continue; }
    if (ids.has(entry.id)) { unreadable.push({ key: LEGACY_AGENT_KEYS.scouts, why: "a second record for its id", entry }); continue; }
    ids.add(entry.id);
    const envelope = frozenScout(entry);
    insert.run(entry.id, entry.house, entry.id, "scout", frozenText(entry.parent) ?? null, null, frozenText(entry.parentIncarnation) ?? null,
      frozenAmount(entry.createdAt), envelope.state, envelope.status, envelope.cpus, envelope.memoryMiB, envelope.launch, JSON.stringify(entry));
  }
  if (unreadable.length) {
    const before = db.query<{ value: string }>("SELECT value FROM state WHERE key = ?").get(UNREADABLE_AGENTS_KEY)?.value;
    let kept: unknown;
    try { kept = before === undefined ? [] : JSON.parse(before); } catch { kept = []; }
    db.run("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [UNREADABLE_AGENTS_KEY, JSON.stringify([...(Array.isArray(kept) ? kept : []), ...unreadable])]);
  }
  db.run("DELETE FROM state WHERE key IN (?, ?)", [LEGACY_AGENT_KEYS.sideworkers, LEGACY_AGENT_KEYS.scouts]);
  return undefined;
}

/**
 * Core's step 2 (F4): no trigger couples two owners' tables (contract §4.3). A cron message's status change moves its
 * run through the store's status listeners (`MessageStatusListeners`, infra/message-status.ts), in the transaction of
 * the change, as the trigger did. `IF EXISTS`: a database that has it not (dropped by hand) upgrades the same.
 */
const cronTriggerDropped = "DROP TRIGGER IF EXISTS cron_message_status;";

/** The key-value records core's third step moves into `approvals` (their old home: the records' `state` table). */
export const LEGACY_WRITES_KEY = "house.connectors.writes.v1";
/** The prefix of the connector writes' single-use request ids, one key each, holding the request's hash. */
export const LEGACY_WRITES_USED_PREFIX = "house.connectors.writes.used.v1.";
/** Where connector writes that could not become an approval's record are kept, as they were (`approvalsFromRecords`). */
export const UNREADABLE_APPROVALS_KEY = "approvals.unreadable.v1";

/**
 * The stored approvals' tables (p2-design.md §3): one row per approval, whatever its provider, and the single-use
 * request ids, kept for good (a record goes after 30 days; its id stays used). Frozen as written here.
 */
const APPROVALS_TABLES = `CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    operation TEXT NOT NULL,
    operation_version INTEGER NOT NULL,
    house TEXT NOT NULL,
    agent TEXT NOT NULL,
    incarnation TEXT,
    connection TEXT,
    account_id TEXT NOT NULL,
    account TEXT NOT NULL,
    policy TEXT NOT NULL CHECK (policy IN ('approval', 'auto')),
    durable INTEGER NOT NULL CHECK (durable IN (0, 1)),
    key_namespace TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    lock_key TEXT,
    params TEXT NOT NULL,
    basis TEXT,
    fingerprint TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('preparing', 'pending', 'executing', 'done', 'failed', 'unknown', 'denied', 'cancelled', 'expired')),
    detail TEXT,
    result TEXT,
    decided_by TEXT,
    cards TEXT NOT NULL DEFAULT '[]',
    data TEXT NOT NULL DEFAULT '{}',
    run TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER,
    ended_at INTEGER
  );
  CREATE INDEX approvals_open ON approvals (state, expires_at);
  CREATE INDEX approvals_agent ON approvals (house, agent);
  CREATE INDEX approvals_key ON approvals (key_namespace, idempotency_key);
  CREATE UNIQUE INDEX approvals_lock ON approvals (lock_key) WHERE lock_key IS NOT NULL AND state IN ('preparing', 'pending', 'executing');
  CREATE TABLE approval_keys (
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    approval TEXT,
    request_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (namespace, key)
  );`;

/** What each state of a connector write as kept before becomes, and what it says then (a restart's, as its service did). */
const FROZEN_WRITE_STATES: Readonly<Record<string, { state: string; detail?: string }>> = {
  pending: { state: "cancelled", detail: "Household restarted before approval." },
  executing: { state: "unknown", detail: "Household restarted during the change. Inspect the account before trying again." },
  succeeded: { state: "done" },
  denied: { state: "denied" },
  cancelled: { state: "cancelled" },
  unknown: { state: "unknown" },
};

/**
 * Core's step 3 (P2.2): the stored approvals' tables, and the connector writes as their service kept them (one list
 * under `LEGACY_WRITES_KEY`, the used request ids one key each) moved in, in one transaction with the tables made.
 *
 * Each write keeps its id, caller, incarnation, account, operation, parameters, result and request id's hash and key,
 * byte for byte (a request id used before stays used). Its provider becomes `connector:<kind>`. None of them is durable
 * and none has a basis: none is ever executed again. One still waiting becomes cancelled and one under way unknown, as
 * a restart left them; the rest keep how they ended. What only its own service shows (the card's words, the
 * connector's name for the owner) goes into `data`. Set aside, as it was, under `UNREADABLE_APPROVALS_KEY`: an entry
 * with no id, workspace, bot or kind, a second one for an id, one in a state Household never wrote, and the list's
 * whole text when it is no JSON list.
 */
function approvalsFromRecords(db: StepDatabase): undefined {
  for (const statement of APPROVALS_TABLES.split(";").map((each) => each.trim()).filter(Boolean)) db.run(statement);
  const raw = db.query<{ value: string }>("SELECT value FROM state WHERE key = ?").get(LEGACY_WRITES_KEY)?.value;
  const unreadable: { key: string; why: string; entry: unknown }[] = [];
  let entries: unknown[] = [];
  if (raw !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    if (Array.isArray(parsed)) entries = parsed;
    else unreadable.push({ key: LEGACY_WRITES_KEY, why: "not a list", entry: raw });
  }
  const insert = db.prepare(`INSERT INTO approvals (id, provider, operation, operation_version, house, agent, incarnation, connection, account_id, account,
    policy, durable, key_namespace, idempotency_key, request_hash, params, fingerprint, state, detail, result, decided_by, data, run, created_at, updated_at, expires_at, ended_at)
    VALUES (?, ?, ?, 1, ?, ?, ?, ?, '', ?, 'approval', 0, 'writes', ?, ?, ?, '', ?, ?, ?, ?, ?, 'legacy', ?, ?, ?, ?)`);
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
  const seen = new Set<string>();
  for (const entry of entries) {
    const own = !!entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Entry) : undefined;
    const id = text(own?.id), house = text(own?.house), pet = text(own?.pet), kind = text(own?.provider);
    if (!own || !id || !house || !pet || !kind) { unreadable.push({ key: LEGACY_WRITES_KEY, why: "no id, workspace, bot or kind", entry }); continue; }
    if (seen.has(id)) { unreadable.push({ key: LEGACY_WRITES_KEY, why: "a second record for its id", entry }); continue; }
    const became = typeof own.state === "string" ? FROZEN_WRITE_STATES[own.state] : undefined;
    if (!became) { unreadable.push({ key: LEGACY_WRITES_KEY, why: "a state Household never wrote", entry }); continue; }
    seen.add(id);
    const expires = Date.parse(text(own.expiresAt) ?? "");
    const expiresAt = Number.isFinite(expires) ? expires : 0;
    // It kept no time of its own: the time it was asked, ten minutes before its expiry (its service's lifetime).
    const createdAt = Math.max(0, expiresAt - 600_000);
    const data = Object.fromEntries(Object.entries({ label: own.label, preview: own.preview }).filter(([, value]) => value !== undefined));
    const detail = became.detail ?? text(own.detail);
    insert.run(id, `connector:${kind}`, text(own.operation) ?? "", house, pet, text(own.incarnation) ?? null, text(own.connection) ?? null, text(own.account) ?? "",
      text(own.key) ?? `legacy:${id}`, text(own.fingerprint) ?? "", JSON.stringify(own.params ?? null), became.state, detail ?? null,
      own.result === undefined ? null : JSON.stringify(own.result), own.approved === true ? JSON.stringify({ via: "chat" }) : null, JSON.stringify(data),
      createdAt, createdAt, expiresAt, createdAt);
  }
  // The used request ids, each with the record it named when there is one (none once its record was dropped).
  const keyed = db.prepare("INSERT OR IGNORE INTO approval_keys (namespace, key, approval, request_hash, created_at) VALUES ('writes', ?, (SELECT id FROM approvals WHERE key_namespace = 'writes' AND idempotency_key = ? ORDER BY rowid DESC LIMIT 1), ?, 0)");
  const used = db.query<{ key: string; value: string }>("SELECT key, value FROM state WHERE substr(key, 1, length(?1)) = ?1 ORDER BY key").all(LEGACY_WRITES_USED_PREFIX);
  for (const { key, value } of used) {
    const id = key.slice(LEGACY_WRITES_USED_PREFIX.length);
    keyed.run(id, id, value);
  }
  // A record whose id lost its key (none should): its id stays used all the same.
  db.run("INSERT OR IGNORE INTO approval_keys (namespace, key, approval, request_hash, created_at) SELECT 'writes', idempotency_key, id, request_hash, 0 FROM approvals WHERE key_namespace = 'writes' AND idempotency_key NOT LIKE 'legacy:%'");
  if (unreadable.length) {
    const before = db.query<{ value: string }>("SELECT value FROM state WHERE key = ?").get(UNREADABLE_APPROVALS_KEY)?.value;
    let kept: unknown;
    try { kept = before === undefined ? [] : JSON.parse(before); } catch { kept = []; }
    db.run("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [UNREADABLE_APPROVALS_KEY, JSON.stringify([...(Array.isArray(kept) ? kept : []), ...unreadable])]);
  }
  db.run("DELETE FROM state WHERE key = ?1 OR substr(key, 1, length(?2)) = ?2", [LEGACY_WRITES_KEY, LEGACY_WRITES_USED_PREFIX]);
  return undefined;
}

/** Household's own schema changes after the frozen history, in order (owner `core`). Append only. */
/**
 * Core's step 4 (P2.5 review): why a start ended an approval (`restartFate`'s reason, or `unreadable`), kept with it,
 * so its old card says Household restarted after any later restart too. NULL for every other end.
 */
const approvalEndReason = "ALTER TABLE approvals ADD COLUMN end_reason TEXT;";

/** The key-value records core's fifth step moves into `approvals`: the emails sent through Email connections. */
export const LEGACY_MAIL_SENDS_KEY = "house.connectors.mail.sends.v1";
/** The prefix of the emails' single-use request ids, one key each, holding `{id, inputHash}`. */
export const LEGACY_MAIL_USED_PREFIX = "house.connectors.mail.used.v1.";

/** What each state of an email as kept before becomes, and what it says then (a restart's, as its service did). */
const FROZEN_SEND_STATES: Readonly<Record<string, { state: string; detail?: string; result?: unknown }>> = {
  preparing: { state: "cancelled", detail: "Household restarted before submission." },
  pending: { state: "cancelled", detail: "Household restarted before submission." },
  sending: { state: "unknown", detail: "Household restarted during submission. The server may have accepted this message; inspect Sent and do not blindly resend." },
  sent: { state: "done", result: { delivery: "sent" } },
  "sent-copy-failed": { state: "done", result: { delivery: "sent", sentCopy: "failed" } },
  denied: { state: "denied" },
  cancelled: { state: "cancelled" },
  failed: { state: "failed" },
  unknown: { state: "unknown" },
};

/**
 * Core's step 5 (P2.7): the emails sent through Email connections as their service kept them (one list under
 * `LEGACY_MAIL_SENDS_KEY`, the used request ids one key each) moved into the stored approvals, under their own key space
 * (`smtp`).
 *
 * Each email keeps its id, caller, incarnation, connection, sender (its account), request id's key and its message's
 * hash, byte for byte (a request id used before stays used, its replay refused, whatever the connection's policy). Its
 * provider is `connector:mail`, its operation `messages.send`. None is durable and none has a basis: none is ever sent
 * again. One still waiting becomes cancelled and one being submitted unknown, as a restart left them; the rest keep how
 * they ended (one sent but its Sent copy not saved is done, saying so). Its message as its service showed it (fields,
 * attachments' names, types, sizes and hashes, Message-ID) goes into `data.send`; its composed wire form is dropped.
 * Set aside under `UNREADABLE_APPROVALS_KEY`, as it was but for its wire form: an entry with no id, workspace, bot or
 * connection, a second one for an id, one in a state Household never wrote; and the list's whole text when it is no
 * JSON list.
 */
function mailSendsFromRecords(db: StepDatabase): undefined {
  const raw = db.query<{ value: string }>("SELECT value FROM state WHERE key = ?").get(LEGACY_MAIL_SENDS_KEY)?.value;
  const unreadable: { key: string; why: string; entry: unknown }[] = [];
  let entries: unknown[] = [];
  if (raw !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    if (Array.isArray(parsed)) entries = parsed;
    else unreadable.push({ key: LEGACY_MAIL_SENDS_KEY, why: "not a list", entry: raw });
  }
  const insert = db.prepare(`INSERT INTO approvals (id, provider, operation, operation_version, house, agent, incarnation, connection, account_id, account,
    policy, durable, key_namespace, idempotency_key, request_hash, params, fingerprint, state, detail, result, data, run, created_at, updated_at, expires_at, ended_at)
    VALUES (?, 'connector:mail', 'messages.send', 1, ?, ?, ?, ?, '', ?, 'approval', 0, 'smtp', ?, ?, 'null', '', ?, ?, ?, ?, 'legacy', ?, ?, ?, ?)`);
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
  const time = (value: unknown): number => { const at = Date.parse(text(value) ?? ""); return Number.isFinite(at) ? at : 0; };
  const seen = new Set<string>();
  // An entry set aside keeps everything but its wire form (`raw`): a message composed to be sent is never kept apart.
  const aside = (why: string, entry: unknown) => {
    const kept = !!entry && typeof entry === "object" && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "raw")) : entry;
    unreadable.push({ key: LEGACY_MAIL_SENDS_KEY, why, entry: kept });
  };
  for (const entry of entries) {
    const own = !!entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Entry) : undefined;
    const id = text(own?.id), house = text(own?.house), pet = text(own?.pet), connection = text(own?.connection);
    if (!own || !id || !house || !pet || !connection) { aside("no id, workspace, bot or connection", entry); continue; }
    if (seen.has(id)) { aside("a second record for its id", entry); continue; }
    const became = typeof own.state === "string" && Object.hasOwn(FROZEN_SEND_STATES, own.state) ? FROZEN_SEND_STATES[own.state] : undefined;
    if (!became) { aside("a state Household never wrote", entry); continue; }
    seen.add(id);
    const createdAt = time(own.createdAt), expiresAt = time(own.expiresAt);
    // Its message as its service showed it: never its wire form (`raw`), nor its key and hash (columns of their own).
    const send = Object.fromEntries(Object.entries({ from: own.from, to: own.to, cc: own.cc, bcc: own.bcc, subject: own.subject, text: own.text, attachments: own.attachments, messageId: own.messageId }).filter(([, value]) => value !== undefined));
    insert.run(id, house, pet, text(own.incarnation) ?? null, connection, text(own.from) ?? "", text(own.key) ?? `legacy:${id}`, text(own.inputHash) ?? "",
      became.state, became.detail ?? text(own.detail) ?? null, became.result === undefined ? null : JSON.stringify(became.result), JSON.stringify({ send }),
      createdAt, createdAt, expiresAt, createdAt);
  }
  // The used request ids, each with the email it named when there is one (none once its email was dropped). One whose
  // value can't be read stays used all the same.
  const keyed = db.prepare("INSERT OR IGNORE INTO approval_keys (namespace, key, approval, request_hash, created_at) VALUES ('smtp', ?, (SELECT id FROM approvals WHERE key_namespace = 'smtp' AND idempotency_key = ? ORDER BY rowid DESC LIMIT 1), ?, 0)");
  const used = db.query<{ key: string; value: string }>("SELECT key, value FROM state WHERE substr(key, 1, length(?1)) = ?1 ORDER BY key").all(LEGACY_MAIL_USED_PREFIX);
  for (const { key, value } of used) {
    const id = key.slice(LEGACY_MAIL_USED_PREFIX.length);
    let hash: unknown;
    try { hash = (JSON.parse(value) as { inputHash?: unknown } | null)?.inputHash; } catch { hash = undefined; }
    keyed.run(id, id, text(hash) ?? "");
  }
  // An email whose id lost its key (none should): its id stays used all the same.
  db.run("INSERT OR IGNORE INTO approval_keys (namespace, key, approval, request_hash, created_at) SELECT 'smtp', idempotency_key, id, request_hash, 0 FROM approvals WHERE key_namespace = 'smtp' AND idempotency_key NOT LIKE 'legacy:%'");
  if (unreadable.length) {
    const before = db.query<{ value: string }>("SELECT value FROM state WHERE key = ?").get(UNREADABLE_APPROVALS_KEY)?.value;
    let kept: unknown;
    try { kept = before === undefined ? [] : JSON.parse(before); } catch { kept = []; }
    db.run("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [UNREADABLE_APPROVALS_KEY, JSON.stringify([...(Array.isArray(kept) ? kept : []), ...unreadable])]);
  }
  db.run("DELETE FROM state WHERE key = ?1 OR substr(key, 1, length(?2)) = ?2", [LEGACY_MAIL_SENDS_KEY, LEGACY_MAIL_USED_PREFIX]);
  return undefined;
}

/**
 * Core's step 6 (P5.5): each inbox's incarnation. What Household keeps for an inbox (its polling state: cursor, failures,
 * backoff) belongs to one incarnation of its id: a generation handed out once, never again (AUTOINCREMENT), when the
 * inbox is made through Household or first seen in a config with none live. Its state is written only while that very
 * generation is live, and goes with it. Every inbox with a polling state kept gets one now, in key order.
 */
const inboxIncarnations = `CREATE TABLE inbox_incarnations (generation INTEGER PRIMARY KEY AUTOINCREMENT, house TEXT NOT NULL, inbox TEXT NOT NULL, UNIQUE (house, inbox));
  INSERT OR IGNORE INTO inbox_incarnations (house, inbox)
    SELECT substr(rest, 1, instr(rest, '/') - 1), substr(rest, instr(rest, '/') + 1)
    FROM (SELECT substr(key, 18) AS rest FROM state WHERE substr(key, 1, 17) = 'house.inboxes.v1.' ORDER BY key)
    WHERE instr(rest, '/') > 1 AND length(rest) > instr(rest, '/');`;

/**
 * Core's step 7 (P5.5): the inbox generation an inbox event queued for a bot came from. NULL for every other message.
 * Each inbox event not finished yet (waiting, or given and not answered) takes its inbox's incarnation (step 6's, by
 * workspace and the inbox its ref names); one whose inbox has none stays NULL, judged as before.
 */
const inboxMessageGeneration = `ALTER TABLE messages ADD COLUMN inbox_generation INTEGER;
  UPDATE messages SET inbox_generation = (
      SELECT generation FROM inbox_incarnations
      WHERE inbox_incarnations.house = messages.house AND inbox_incarnations.inbox = substr(messages.ref, 13, instr(substr(messages.ref, 13), ':') - 1))
    WHERE origin = 'inbox' AND status IN ('received', 'delivered') AND substr(ref, 1, 12) = 'house-inbox:' AND instr(substr(ref, 13), ':') > 1;`;

export const CORE_MIGRATIONS: readonly OwnerMigration[] = [agentsFromRecords, cronTriggerDropped, approvalsFromRecords, approvalEndReason, mailSendsFromRecords, inboxIncarnations, inboxMessageGeneration];

/** Household's own owner: required (no database opens without it). */
export const coreMigrations = (): OwnerMigrations => ({ owner: CORE_OWNER, migrations: CORE_MIGRATIONS, required: true });

/**
 * Brings the database up to date: the frozen history first, then each owner of `registry` (`MigrationRegistry.migrate`).
 * Resolves to the owners' data it left behind (newer than the code knows, or a failed upgrade); a database whose
 * history or core is newer, or whose core fails to upgrade, is not opened.
 */
export function migrate(db: Database, registry: MigrationRegistry): OwnerProblem[] {
  // One step at a time, each in a transaction that reads the version under the write lock it records it under
  // (`BEGIN IMMEDIATE`): two connections opening the database at once never run a step twice.
  const step = db.transaction((): boolean => {
    const { user_version: version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
    if (version > SCHEMA_VERSION) throw newerDatabase(db.filename, `schema ${version}`);
    if (version === SCHEMA_VERSION) return false;
    const sql = MIGRATIONS[version]!;
    if (typeof sql === "string") db.run(sql);
    else sql(db);
    db.run(`PRAGMA user_version = ${version + 1}`);
    return true;
  });
  while (step.immediate()) { /* the next step */ }
  return registry.migrate(db);
}
