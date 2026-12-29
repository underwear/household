import { Database, type SQLQueryBindings } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ApprovalPreview } from "../core/approvals";
import {
  APPROVAL_STATES, OPEN_STATES, RESTART_DETAIL, TERMINAL_STATES, cardTagsOf, isCard, move, restartFate,
  type ApprovalBlobInfo, type ApprovalDecider, type ApprovalKeyNamespace, type ApprovalRecord, type ApprovalState, type RestartContext, type RestartReason, type StoredCard,
} from "../core/approval-records";

/*
 * The stored approvals (core/approval-records.ts) in the database's tables `approvals` and `approval_keys` (core's third
 * migration, infra/sqlite-schema.ts). Every row is parsed as it is read: one that does not parse is never handed out,
 * so never executed. A state changes only by a move the model has (`move`), checked against the state read in the same
 * transaction; an execution is claimed by one compare-and-set, its commit forced to the disk (p2-design.md §2.4).
 */

/** A record as kept, with what only its provider's own views read (`data`: a connector's name for the owner, its card's words). */
export interface StoredApproval extends ApprovalRecord {
  data: Record<string, unknown>;
}

/** What may change of a record: its state (by a move the model has) and what goes with it; never who asked, or for what key. */
export interface ApprovalChange {
  state?: ApprovalState;
  detail?: string;
  params?: unknown;
  basis?: string;
  fingerprint?: string;
  result?: unknown;
  decidedBy?: ApprovalDecider;
  decidedAt?: number;
  cards?: readonly StoredCard[];
  data?: Record<string, unknown>;
  /** Only where none is recorded: a record from before incarnations, stamped as its deleted bot's. */
  incarnation?: string;
  /** Why Household's stop ended it (as a start ends what a crash left): its card then says Household restarted. */
  endReason?: RestartReason;
}

/** Where the run that last owned the records is kept: outside the database, so no backup or copy of it carries it. */
export interface RunLineage {
  read(): string | undefined;
  write(run: string): void;
}

/** What a start did with the records (`claimStart`). */
export interface ClaimedStart {
  run: string;
  /** The run before, as the lineage had it. */
  lastRun?: string;
  /** Waiting records kept, now this run's: still to be checked against who runs now. */
  kept: string[];
  ended: { id: string; state: ApprovalState; reason: RestartReason | "unreadable" }[];
}

/** How long an ended record is kept, and how many of a workspace's at most (the newest). */
export const APPROVAL_RETENTION = { ms: 30 * 86400_000, perWorkspace: 200 } as const;

export interface ApprovalStore {
  /** This run's id, drawn as the store opens: every record written now carries it. */
  readonly run: string;
  /**
   * A new record, and its request id marked used (`used`) in the same transaction, for good. Throws `ApprovalLocked`
   * when another open record holds its `lockKey`.
   */
  insert(record: StoredApproval): void;
  get(id: string): StoredApproval | undefined;
  /**
   * The record of workspace `house` one of whose cards is post `ref` (`StoredCard.ref`) of channel `channel` (its key,
   * `cardChannel`), if any: another channel's card under the same ref is not it (D11).
   */
  byCard(house: string, channel: string, ref: string): StoredApproval | undefined;
  /**
   * The record of workspace `house` one of whose card tags (`CardTag`, its `data.cardTags`) is `tag`, if any: which post
   * it is, and through what channel, is for the caller to check.
   */
  byCardTag(house: string, tag: string): StoredApproval | undefined;
  /** The newest record of a request id. */
  byKey(namespace: ApprovalKeyNamespace, key: string): StoredApproval | undefined;
  /** Whether a request id was ever used, and for what request (its hash): kept after its record went. */
  used(namespace: ApprovalKeyNamespace, key: string): { approval?: string; requestHash: string } | undefined;
  /** The records (of a workspace, of its agent), those ended first, each part in the order they were made. */
  list(filter?: { house?: string; agent?: string }): StoredApproval[];
  /**
   * `change` made to the record, while its state is one of `from`, read in the same transaction (a state through
   * `move`: a move the model has not throws). The record as it is then; undefined when it is not (any more) in `from`.
   */
  update(id: string, from: readonly ApprovalState[], change: ApprovalChange, at: number): StoredApproval | undefined;
  /**
   * The owner's approval claimed: `pending → executing`, only while it waits, is the record whose fingerprint the owner
   * saw, and had not expired when the decision was taken (`lockedAt`); a durable one only with its basis and
   * fingerprint. Whether this call claimed it: one call wins. The only way an asked-for record is executed.
   */
  claim(id: string, claim: { fingerprint: string; lockedAt: number; decidedBy: ApprovalDecider; at: number }): boolean;
  /** Ended records past their time or past the newest of their workspace dropped (`APPROVAL_RETENTION`); their ids. */
  prune(now: number): string[];
  /**
   * The start's claim on the records, once this daemon is the only one (`serveControl` succeeded): each record of an
   * earlier run under way or waiting meets its fate (`restartFate`), those kept become this run's, and this run is
   * written as the lineage. A row that does not parse ends as one under way would (cancelled, or unknown if executing).
   */
  claimStart(options: { lineage: RunLineage; now: number } & Omit<RestartContext, "now" | "lastRun">): ClaimedStart;
  /** The ids of every record under way or waiting. */
  openIds(): string[];
  /** The ids of rows that do not parse: never handed out. */
  unreadable(): string[];
  /** Every provider any record names, ended ones included (what a plugin may not take: D15). */
  providers?(): string[];
  transaction<T>(work: () => T): T;
}

/** Another open record holds the lock key (a draft already waiting for its card's answer). */
export class ApprovalLocked extends Error {}

interface Row {
  id: string; provider: string; operation: string; operation_version: number; house: string; agent: string; incarnation: string | null; connection: string | null;
  account_id: string; account: string; policy: string; durable: number; key_namespace: string; idempotency_key: string; request_hash: string; lock_key: string | null;
  params: string; basis: string | null; fingerprint: string; state: string; detail: string | null; result: string | null; decided_by: string | null;
  cards: string; data: string; run: string; created_at: number; updated_at: number; expires_at: number; decided_at: number | null; ended_at: number | null; end_reason: string | null;
}

const json = z.string().transform((text, ctx) => {
  try { return JSON.parse(text) as unknown; } catch { ctx.addIssue({ code: "custom", message: "not JSON" }); return z.NEVER; }
});
const deciderSchema = z.strictObject({ via: z.enum(["chat", "admin", "cli", "policy"]), channel: z.string().optional(), person: z.string().optional() });
const cardSchema = z.strictObject({
  channel: z.string(), place: z.string(), ref: z.string(), start: z.string().optional(), split: z.boolean(), format: z.enum(["plain", "html"]),
  headline: z.string(), run: z.string(), reposts: z.number().int().min(0), closed: z.literal(true).optional(),
});
const rowSchema = z.object({
  id: z.string().min(1), provider: z.string().min(1), operation: z.string(), operation_version: z.number().int().min(1), house: z.string().min(1), agent: z.string().min(1),
  incarnation: z.string().nullable(), connection: z.string().nullable(), account_id: z.string(), account: z.string(), policy: z.enum(["approval", "auto"]),
  durable: z.union([z.literal(0), z.literal(1)]), key_namespace: z.enum(["writes", "smtp"]), idempotency_key: z.string().min(1), request_hash: z.string(),
  lock_key: z.string().nullable(), params: json, basis: z.string().nullable(), fingerprint: z.string(), state: z.enum(APPROVAL_STATES), detail: z.string().nullable(),
  result: json.nullable(), decided_by: json.pipe(deciderSchema).nullable(), cards: json.pipe(z.array(cardSchema)), data: json.pipe(z.record(z.string(), z.unknown())),
  run: z.string().min(1), created_at: z.number(), updated_at: z.number(), expires_at: z.number(), decided_at: z.number().nullable(), ended_at: z.number().nullable(),
  end_reason: z.custom<RestartReason | "unreadable">((value) => value === "unreadable" || (typeof value === "string" && Object.hasOwn(RESTART_DETAIL, value))).nullable(),
});

/** The record a row holds, or undefined when it does not parse. */
function toApproval(row: Row): StoredApproval | undefined {
  const parsed = rowSchema.safeParse(row);
  if (!parsed.success) return undefined;
  const r = parsed.data;
  return {
    id: r.id, provider: r.provider, operation: r.operation, operationVersion: r.operation_version, house: r.house, agent: r.agent,
    ...(r.incarnation !== null ? { incarnation: r.incarnation } : {}), ...(r.connection !== null ? { connection: r.connection } : {}),
    accountId: r.account_id, account: r.account, policy: r.policy, durable: r.durable === 1, keyNamespace: r.key_namespace,
    idempotencyKey: r.idempotency_key, requestHash: r.request_hash, ...(r.lock_key !== null ? { lockKey: r.lock_key } : {}),
    params: r.params, ...(r.basis !== null ? { basis: r.basis } : {}), fingerprint: r.fingerprint, state: r.state,
    ...(r.detail !== null ? { detail: r.detail } : {}), ...(r.result !== null ? { result: r.result } : {}),
    ...(r.decided_by !== null ? { decidedBy: r.decided_by } : {}), cards: r.cards, run: r.run,
    createdAt: r.created_at, updatedAt: r.updated_at, expiresAt: r.expires_at,
    ...(r.decided_at !== null ? { decidedAt: r.decided_at } : {}), ...(r.ended_at !== null ? { endedAt: r.ended_at } : {}),
    ...(r.end_reason !== null ? { endReason: r.end_reason } : {}),
    data: r.data,
  };
}

const list = (states: readonly string[]) => states.map((state) => `'${state}'`).join(", ");
const OPEN = list(OPEN_STATES), TERMINAL = list(TERMINAL_STATES);
/** A JSON column's text, NULL for nothing. */
const column = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));

export class SqliteApprovalStore implements ApprovalStore {
  readonly run = `run-${randomUUID()}`;

  constructor(private readonly db: Database) {}

  insert(record: StoredApproval): void {
    this.transaction(() => {
      try {
        this.db.run(`INSERT INTO approvals (id, provider, operation, operation_version, house, agent, incarnation, connection, account_id, account, policy, durable,
          key_namespace, idempotency_key, request_hash, lock_key, params, basis, fingerprint, state, detail, result, decided_by, cards, data, run,
          created_at, updated_at, expires_at, decided_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
          record.id, record.provider, record.operation, record.operationVersion, record.house, record.agent, record.incarnation ?? null, record.connection ?? null,
          record.accountId, record.account, record.policy, record.durable ? 1 : 0, record.keyNamespace, record.idempotencyKey, record.requestHash, record.lockKey ?? null,
          JSON.stringify(record.params ?? null), record.basis ?? null, record.fingerprint, record.state, record.detail ?? null, column(record.result),
          column(record.decidedBy), JSON.stringify(record.cards), JSON.stringify(record.data), record.run,
          record.createdAt, record.updatedAt, record.expiresAt, record.decidedAt ?? null, record.endedAt ?? null,
        ]);
      } catch (error) {
        if (record.lockKey !== undefined && /UNIQUE constraint failed: approvals\.lock_key/.test((error as Error).message)) throw new ApprovalLocked(`another open approval holds ${record.lockKey}`);
        throw error;
      }
      this.db.run("INSERT OR IGNORE INTO approval_keys (namespace, key, approval, request_hash, created_at) VALUES (?, ?, ?, ?, ?)", [record.keyNamespace, record.idempotencyKey, record.id, record.requestHash, record.createdAt]);
    });
  }

  get(id: string): StoredApproval | undefined {
    const row = this.db.query<Row, [string]>("SELECT * FROM approvals WHERE id = ?").get(id);
    return row ? toApproval(row) : undefined;
  }

  byCard(house: string, channel: string, ref: string): StoredApproval | undefined {
    // Its cards' JSON read where it is kept; a row whose cards are not JSON is no card's (`json_valid`). The newest whose
    // card under that ref is the channel's, as read (`isCard`: a card kept without its channel's key goes by its place).
    const rows = this.db.query<Row, [string, string]>(
      "SELECT * FROM approvals WHERE house = ? AND json_valid(cards) AND EXISTS (SELECT 1 FROM json_each(approvals.cards) WHERE json_extract(json_each.value, '$.ref') = ?) ORDER BY rowid DESC",
    ).all(house, ref);
    for (const row of rows) {
      const record = toApproval(row);
      if (record?.cards.some((card) => isCard(card, channel, ref))) return record;
    }
    return undefined;
  }

  byCardTag(house: string, tag: string): StoredApproval | undefined {
    // Its tags read where they are kept; a row whose data is not JSON has none (`json_valid`), an entry that is no object
    // is no tag (read only as one: `CASE`, never `json_extract` of a bare string). The newest that parses.
    const rows = this.db.query<Row, [string, string]>(
      "SELECT * FROM approvals WHERE house = ? AND json_valid(data) AND json_type(data, '$.cardTags') = 'array' AND EXISTS (SELECT 1 FROM json_each(approvals.data, '$.cardTags') WHERE CASE WHEN json_each.type = 'object' THEN json_extract(json_each.value, '$.tag') END = ?) ORDER BY rowid DESC",
    ).all(house, tag);
    for (const row of rows) {
      const record = toApproval(row);
      if (record && cardTagsOf(record.data).some((each) => each.tag === tag)) return record;
    }
    return undefined;
  }

  byKey(namespace: ApprovalKeyNamespace, key: string): StoredApproval | undefined {
    const row = this.db.query<Row, [string, string]>("SELECT * FROM approvals WHERE key_namespace = ? AND idempotency_key = ? ORDER BY rowid DESC LIMIT 1").get(namespace, key);
    return row ? toApproval(row) : undefined;
  }

  used(namespace: ApprovalKeyNamespace, key: string): { approval?: string; requestHash: string } | undefined {
    const row = this.db.query<{ approval: string | null; request_hash: string }, [string, string]>("SELECT approval, request_hash FROM approval_keys WHERE namespace = ? AND key = ?").get(namespace, key);
    return row ? { ...(row.approval !== null ? { approval: row.approval } : {}), requestHash: row.request_hash } : undefined;
  }

  list(filter: { house?: string; agent?: string } = {}): StoredApproval[] {
    const where: string[] = [], params: SQLQueryBindings[] = [];
    if (filter.house !== undefined) { where.push("house = ?"); params.push(filter.house); }
    if (filter.agent !== undefined) { where.push("agent = ?"); params.push(filter.agent); }
    const rows = this.db.query<Row, SQLQueryBindings[]>(`SELECT * FROM approvals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY state IN (${OPEN}), created_at, rowid`).all(...params);
    return rows.flatMap((row) => toApproval(row) ?? []);
  }

  update(id: string, from: readonly ApprovalState[], change: ApprovalChange, at: number): StoredApproval | undefined {
    const work = () => this.transaction(() => {
      const before = this.get(id);
      if (!before || !from.includes(before.state)) return undefined;
      // One path to an execution of what the owner was asked: `claim`. Only a change made without asking starts here.
      if (change.state === "executing" && before.state !== "executing" && !(before.state === "preparing" && before.policy === "auto")) throw new Error(`approval ${id}: an execution of what the owner is asked is claimed (claim), never set`);
      // What is fingerprinted is made while it is prepared, and never changes after (the owner decides on it).
      if ((change.basis !== undefined || change.fingerprint !== undefined) && before.state !== "preparing") throw new Error(`approval ${id}: its basis and fingerprint change only while it is prepared`);
      const moved: StoredApproval = change.state === undefined || change.state === before.state ? { ...before, updatedAt: at } : { ...move(before, change.state, at), data: before.data };
      if (change.incarnation !== undefined && before.incarnation !== undefined && before.incarnation !== change.incarnation) throw new Error(`approval ${id}: its incarnation is recorded already`);
      const next: StoredApproval = {
        ...moved,
        ...(change.detail !== undefined ? { detail: change.detail } : {}),
        ...("params" in change ? { params: change.params } : {}),
        ...(change.basis !== undefined ? { basis: change.basis } : {}),
        ...(change.fingerprint !== undefined ? { fingerprint: change.fingerprint } : {}),
        ...("result" in change ? { result: change.result } : {}),
        ...(change.decidedBy !== undefined ? { decidedBy: change.decidedBy } : {}),
        ...(change.decidedAt !== undefined ? { decidedAt: change.decidedAt } : {}),
        ...(change.cards !== undefined ? { cards: change.cards } : {}),
        ...(change.data !== undefined ? { data: change.data } : {}),
        ...(change.incarnation !== undefined ? { incarnation: change.incarnation } : {}),
        ...(change.endReason !== undefined ? { endReason: change.endReason } : {}),
      };
      this.db.run(`UPDATE approvals SET state = ?, detail = ?, params = ?, basis = ?, fingerprint = ?, result = ?, decided_by = ?, decided_at = ?, cards = ?, data = ?,
        incarnation = ?, updated_at = ?, ended_at = ?, end_reason = ? WHERE id = ?`, [
        next.state, next.detail ?? null, JSON.stringify(next.params ?? null), next.basis ?? null, next.fingerprint, column(next.result), column(next.decidedBy),
        next.decidedAt ?? null, JSON.stringify(next.cards), JSON.stringify(next.data), next.incarnation ?? null, next.updatedAt, next.endedAt ?? null, next.endReason ?? null, id,
      ]);
      return next;
    });
    // An execution's claim reaches the disk before anything is done outside: a power cut never forgets it.
    return change.state === "executing" ? this.durably(work) : work();
  }

  claim(id: string, { fingerprint, lockedAt, decidedBy, at }: { fingerprint: string; lockedAt: number; decidedBy: ApprovalDecider; at: number }): boolean {
    return this.durably(() => this.db.run(
      // A durable one is executed by name from its basis: never one without (an in-run one has none until P2.6).
      "UPDATE approvals SET state = 'executing', decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ? AND state = 'pending' AND fingerprint = ? AND expires_at > ? AND (durable = 0 OR (basis IS NOT NULL AND fingerprint <> ''))",
      [JSON.stringify(decidedBy), at, at, id, fingerprint, lockedAt],
    ).changes === 1);
  }

  prune(now: number): string[] {
    return this.transaction(() => {
      const gone = this.db.query<{ id: string }, [number, number]>(`SELECT id FROM (
          SELECT id, COALESCE(ended_at, updated_at) AS ended, ROW_NUMBER() OVER (PARTITION BY house ORDER BY COALESCE(ended_at, updated_at) DESC, rowid DESC) AS newest
          FROM approvals WHERE state IN (${TERMINAL})
        ) WHERE ended < ? OR newest > ?`).all(now - APPROVAL_RETENTION.ms, APPROVAL_RETENTION.perWorkspace).map(({ id }) => id);
      for (const id of gone) this.db.run("DELETE FROM approvals WHERE id = ?", [id]);
      return gone;
    });
  }

  claimStart({ lineage, now, provider, operation, blobs }: { lineage: RunLineage; now: number } & Omit<RestartContext, "now" | "lastRun">): ClaimedStart {
    const lastRun = lineage.read();
    const kept: string[] = [], ended: ClaimedStart["ended"] = [];
    this.transaction(() => {
      // Those this run wrote already are its own: none of a restart's business.
      const rows = this.db.query<Row, [string]>(`SELECT * FROM approvals WHERE state IN (${OPEN}) AND run != ? ORDER BY rowid`).all(this.run);
      for (const row of rows) {
        const record = toApproval(row);
        if (!record) {
          const state = row.state === "executing" ? "unknown" : "cancelled";
          this.db.run("UPDATE approvals SET state = ?, detail = ?, updated_at = ?, ended_at = ?, end_reason = 'unreadable' WHERE id = ?", [state, state === "unknown" ? "Its record could not be read after a restart. It may have happened: check the account. It will not run again." : "Its record could not be read after a restart; nothing was done.", now, now, row.id]);
          ended.push({ id: row.id, state, reason: "unreadable" });
          continue;
        }
        const fate = restartFate(record, { now, lastRun, provider, operation, blobs });
        if (fate.fate === "keep") {
          this.db.run("UPDATE approvals SET run = ?, updated_at = ? WHERE id = ?", [this.run, now, record.id]);
          kept.push(record.id);
        } else if (fate.fate === "end") {
          const next = move(record, fate.state, now, fate.detail);
          this.db.run("UPDATE approvals SET state = ?, detail = ?, updated_at = ?, ended_at = ?, end_reason = ? WHERE id = ?", [next.state, next.detail ?? null, now, now, fate.reason, record.id]);
          ended.push({ id: record.id, state: next.state, reason: fate.reason });
        }
      }
      this.prune(now);
    });
    // Written once the records are: a crash in between only ends more of them at the next start (fail-safe).
    lineage.write(this.run);
    return { run: this.run, ...(lastRun !== undefined ? { lastRun } : {}), kept, ended };
  }

  openIds(): string[] {
    return this.db.query<{ id: string }, []>(`SELECT id FROM approvals WHERE state IN (${OPEN}) ORDER BY rowid`).all().map(({ id }) => id);
  }

  unreadable(): string[] {
    return this.db.query<Row, []>("SELECT * FROM approvals ORDER BY rowid").all().filter((row) => !toApproval(row)).map((row) => row.id);
  }

  providers(): string[] {
    return this.db.query<{ provider: string }, []>("SELECT DISTINCT provider FROM approvals ORDER BY provider").all().map(({ provider }) => provider);
  }

  transaction<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }

  /** `work` with every commit in it forced to the disk (macOS: F_FULLFSYNC), then as before. */
  private durably<T>(work: () => T): T {
    const { fullfsync } = this.db.query<{ fullfsync: number }, []>("PRAGMA fullfsync").get()!;
    if (fullfsync) return work();
    this.db.run("PRAGMA fullfsync = ON");
    try { return work(); } finally { this.db.run("PRAGMA fullfsync = OFF"); }
  }
}

/** The blobs a record's basis says it carries (none without a basis, or with one that does not say). */
export function basisBlobs(record: Pick<ApprovalRecord, "basis">): ApprovalBlobInfo[] {
  if (record.basis === undefined) return [];
  try {
    const parsed = z.object({ blobs: z.array(z.object({ name: z.string().optional(), type: z.string(), size: z.number(), sha256: z.string() })) }).safeParse(JSON.parse(record.basis));
    return parsed.success ? parsed.data.blobs.map(({ name, type, size, sha256 }) => ({ ...(name !== undefined ? { name } : {}), type, size, sha256 })) : [];
  } catch { return []; }
}

const factSchema = z.strictObject({ label: z.string(), value: z.string(), quote: z.boolean().optional() });
/** What a basis says the owner is shown (`ApprovalPreview`), checked as it is read back. */
const previewSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("message"), what: z.string(), to: z.string(), address: z.string().optional(), text: z.string(), from: z.string().optional(), facts: z.array(factSchema).optional(), shown: z.array(z.string()) }),
  z.strictObject({ kind: z.literal("change"), where: z.string(), action: z.string(), facts: z.array(factSchema).optional(), shown: z.array(z.string()) }),
]);

/** What the owner is shown of a record, as its basis has it (the fingerprinted text); none without one, or a bad one. */
export function basisPreview(record: Pick<ApprovalRecord, "basis">): ApprovalPreview | undefined {
  if (record.basis === undefined) return undefined;
  try {
    const parsed = z.object({ preview: previewSchema }).safeParse(JSON.parse(record.basis));
    return parsed.success ? parsed.data.preview : undefined;
  } catch { return undefined; }
}

/**
 * The lineage file: in the state dir, never in an export (which carries only the database's snapshot); a pre-restore
 * backup keeps it, as it is, for that restore's abandon to put back (app/migrate-restore.ts).
 */
export const approvalRunFile = (stateDir: string) => join(stateDir, "approvals.run");

const RUN_ID = /^run-[0-9a-f-]{36}$/;

/** The run that last owned the records, in `path` (0600, replaced whole): none when it is missing or not a run's id. */
export function runLineageFile(path: string): RunLineage {
  return {
    read: () => {
      if (!existsSync(path)) return undefined;
      const text = readFileSync(path, "utf8").trim();
      return RUN_ID.test(text) ? text : undefined;
    },
    write: (run) => {
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, `${run}\n`, { mode: 0o600 });
      renameSync(temporary, path);
    },
  };
}

/** What an exported change that was waiting or being prepared says in the export (and after it is imported). */
export const EXPORTED_DETAIL = "Exported while it waited: an export never carries a change waiting for approval; nothing was done.";
/** The headline an exported change's cards keep (theirs said what it would do, to whom): what closing one shows. */
export const EXPORTED_HEADLINE = "A change a bot asked you to approve";
/** What an exported change that was under way says: it may have happened in the household it was exported from. */
export const EXPORTED_UNKNOWN = "Exported while it was being carried out: it may have happened; check the account. It will not run again.";

/**
 * An export's copy of the database (`path`, the staging snapshot), scrubbed so that it never carries a waiting change
 * (p2-design.md §3): one being prepared or waiting is cancelled, one under way unknown, and none keeps its basis (what
 * was shown and would be done, its blobs' hashes: blobs are never exported), its parameters, its data (a preview) or
 * its cards' headlines («Send an email to …?»: a card closed after the restore says `EXPORTED_HEADLINE`). The run
 * lineage still cancels anything waiting a copy restored from elsewhere carries. No record of any state keeps its cards'
 * tags (`data.cardTags`: they answer a card); the rest of an ended record's history stays. `ended`: how many the export
 * ended; `untagged`: how many records lost their tags (ended ones included). Both none when the copy has no approvals.
 */
export function scrubExportedApprovals(path: string, now: number): { ended: number; untagged: number } {
  const db = new Database(path);
  try {
    if (!db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'approvals'").get()) return { ended: 0, untagged: 0 };
    const scrubbed = db.transaction(() => {
      // A card's tag answers it: never in an export, whatever state its record is in (the rest of its history stays).
      const untagged = db.run("UPDATE approvals SET data = json_remove(data, '$.cardTags') WHERE json_valid(data) AND json_type(data, '$.cardTags') IS NOT NULL").changes;
      // Its cards' headlines say what it would do (to whom): a generic one instead, each card otherwise as it was (to close it).
      for (const row of db.query<{ id: string; cards: string }, []>("SELECT id, cards FROM approvals WHERE state IN ('preparing', 'pending', 'executing')").all()) {
        let cards: unknown;
        try { cards = JSON.parse(row.cards); } catch { cards = []; }
        const kept = Array.isArray(cards) ? cards.map((card: unknown) => (typeof card === "object" && card !== null ? { ...card, headline: EXPORTED_HEADLINE } : card)) : [];
        db.run("UPDATE approvals SET cards = ? WHERE id = ?", [JSON.stringify(kept), row.id]);
      }
      // Nor what it would send in any other column: its parameters and what is kept with it (a preview) go too.
      const waiting = db.run("UPDATE approvals SET state = 'cancelled', detail = ?, basis = NULL, params = 'null', data = '{}', updated_at = ?, ended_at = ? WHERE state IN ('preparing', 'pending')", [EXPORTED_DETAIL, now, now]).changes;
      const underWay = db.run("UPDATE approvals SET state = 'unknown', detail = ?, basis = NULL, params = 'null', data = '{}', updated_at = ?, ended_at = ? WHERE state = 'executing'", [EXPORTED_UNKNOWN, now, now]).changes;
      return { ended: waiting + underWay, untagged };
    })();
    // Rewritten whole: what the scrubbed bases and tags held never survives in the copy's free pages.
    if (scrubbed.ended || scrubbed.untagged) db.run("VACUUM");
    return scrubbed;
  } finally {
    db.close();
  }
}
