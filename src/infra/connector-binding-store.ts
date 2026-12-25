import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { BoundPet } from "../core/connector-bindings";
import { connectorWritePolicySchema, type ConnectorWritePolicy } from "../core/connector-write-policy";
import type { OwnerMigrations } from "./migration-registry";

/*
 * Household's records of which bots use each connection, and how (p4-design.md D6, §3.2, §7.2): an optional owner of
 * its own, `connector-host`, so Household 0.21 and 0.20 treat its tables as an unknown owner's and leave them alone (the
 * database stays theirs to open after a downgrade). Core's own version is never touched by it.
 *
 * `connector_bindings`: a connection's bots, each `{name, incarnation}`, and its write policy; `fields` holds a kind's
 * own binding fields beyond the policy (Mail's `sendPolicy` and `allowManage`), as JSON, NULL for none.
 * `connector_pending`: a removed workspace's connections still to forget while their plugin is off.
 */

export const CONNECTOR_HOST_OWNER = "connector-host";

/** The owner's steps: append only. */
export const CONNECTOR_HOST_MIGRATIONS: readonly string[] = [
  `CREATE TABLE connector_bindings (
    provider TEXT NOT NULL, house TEXT NOT NULL, connection TEXT NOT NULL,
    account TEXT NOT NULL, account_id TEXT,
    pets TEXT NOT NULL,
    write_policy TEXT NOT NULL CHECK (write_policy IN ('disabled','approval','auto')),
    fields TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (provider, house, connection));
  CREATE TABLE connector_pending (
    provider TEXT NOT NULL, house TEXT NOT NULL, connection TEXT NOT NULL,
    what TEXT NOT NULL CHECK (what IN ('forget')), created_at INTEGER NOT NULL,
    PRIMARY KEY (provider, house, connection));`,
];

export const connectorHostMigrations = (): OwnerMigrations => ({ owner: CONNECTOR_HOST_OWNER, migrations: CONNECTOR_HOST_MIGRATIONS });

/** A connection's binding as kept. */
export interface StoredBinding {
  /** The connector kind (`google`, `mail`; a plugin's kind later). */
  provider: string;
  house: string;
  connection: string;
  /** The account, in the owner's words, and the provider's id of it (what a reconnect must match). */
  account: string;
  accountId?: string;
  pets: BoundPet[];
  writePolicy: ConnectorWritePolicy;
  /** The kind's own binding fields beyond its write policy (Mail's `sendPolicy`, `allowManage`); none for most. */
  fields?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

/** A removed workspace's connection to forget once its plugin is on again. */
export interface PendingForget { provider: string; house: string; connection: string; createdAt: number }

/** What the bindings' service reads and writes of the records. */
export interface ConnectorBindingStore {
  /** Whether its tables are there at this Household's version (its migration ran, and no newer Household's left them). */
  readable(): boolean;
  /** Every binding, of `provider` when given. */
  list(provider?: string): StoredBinding[];
  get(provider: string, house: string, connection: string): StoredBinding | undefined;
  put(binding: StoredBinding): void;
  delete(provider: string, house: string, connection: string): void;
  pending(provider?: string): PendingForget[];
  addPending(row: PendingForget): void;
  deletePending(provider: string, house: string, connection: string): void;
  /** `work` in one write transaction (`BEGIN IMMEDIATE`): all of it, or nothing of it. */
  atomically<T>(work: () => T): T;
}

interface BindingRow { provider: string; house: string; connection: string; account: string; account_id: string | null; pets: string; write_policy: string; fields: string | null; created_at: number; updated_at: number }
interface PendingRow { provider: string; house: string; connection: string; created_at: number }

const boundPets = z.array(z.strictObject({ name: z.string().min(1), incarnation: z.string().min(1) }));
const fieldsSchema = z.record(z.string(), z.unknown());

/** JSON, or undefined when it isn't. */
const parsed = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/**
 * A row as the service takes it, parsed at the boundary and read fail-closed: bots that can't be read are none, a
 * policy that can't be read is read only, fields that can't be read are none (each kind reads absent fields as off).
 */
const toBinding = (row: BindingRow): StoredBinding => {
  const pets = boundPets.safeParse(parsed(row.pets));
  const policy = connectorWritePolicySchema.safeParse(row.write_policy);
  const fields = row.fields === null ? undefined : fieldsSchema.safeParse(parsed(row.fields));
  return {
    provider: row.provider, house: row.house, connection: row.connection, account: row.account,
    ...(row.account_id === null ? {} : { accountId: row.account_id }),
    pets: pets.success ? pets.data : [],
    writePolicy: policy.success ? policy.data : "disabled",
    ...(fields?.success ? { fields: fields.data } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
};

/** The records in Household's database (owner `connector-host`). */
export class SqliteConnectorBindingStore implements ConnectorBindingStore {
  constructor(private readonly db: Database) {}

  readable(): boolean {
    const table = this.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owner_versions'").get();
    if (!table) return false;
    const version = this.db.query<{ version: number }, [string]>("SELECT version FROM owner_versions WHERE owner = ?").get(CONNECTOR_HOST_OWNER)?.version;
    return version === CONNECTOR_HOST_MIGRATIONS.length;
  }

  list(provider?: string): StoredBinding[] {
    const rows = provider === undefined
      ? this.db.query<BindingRow, []>("SELECT * FROM connector_bindings ORDER BY provider, house, created_at, connection").all()
      : this.db.query<BindingRow, [string]>("SELECT * FROM connector_bindings WHERE provider = ? ORDER BY house, created_at, connection").all(provider);
    return rows.map(toBinding);
  }

  get(provider: string, house: string, connection: string): StoredBinding | undefined {
    const row = this.db.query<BindingRow, [string, string, string]>("SELECT * FROM connector_bindings WHERE provider = ? AND house = ? AND connection = ?").get(provider, house, connection);
    return row ? toBinding(row) : undefined;
  }

  put(binding: StoredBinding): void {
    this.db.run(
      `INSERT INTO connector_bindings (provider, house, connection, account, account_id, pets, write_policy, fields, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, house, connection) DO UPDATE SET account = excluded.account, account_id = excluded.account_id, pets = excluded.pets,
         write_policy = excluded.write_policy, fields = excluded.fields, updated_at = excluded.updated_at`,
      [binding.provider, binding.house, binding.connection, binding.account, binding.accountId ?? null, JSON.stringify(binding.pets), binding.writePolicy,
        binding.fields === undefined ? null : JSON.stringify(binding.fields), binding.createdAt, binding.updatedAt],
    );
  }

  delete(provider: string, house: string, connection: string): void {
    this.db.run("DELETE FROM connector_bindings WHERE provider = ? AND house = ? AND connection = ?", [provider, house, connection]);
  }

  pending(provider?: string): PendingForget[] {
    const rows = provider === undefined
      ? this.db.query<PendingRow, []>("SELECT provider, house, connection, created_at FROM connector_pending ORDER BY created_at, provider, house, connection").all()
      : this.db.query<PendingRow, [string]>("SELECT provider, house, connection, created_at FROM connector_pending WHERE provider = ? ORDER BY created_at, house, connection").all(provider);
    return rows.map((row) => ({ provider: row.provider, house: row.house, connection: row.connection, createdAt: row.created_at }));
  }

  addPending(row: PendingForget): void {
    this.db.run("INSERT INTO connector_pending (provider, house, connection, what, created_at) VALUES (?, ?, ?, 'forget', ?) ON CONFLICT (provider, house, connection) DO NOTHING", [row.provider, row.house, row.connection, row.createdAt]);
  }

  deletePending(provider: string, house: string, connection: string): void {
    this.db.run("DELETE FROM connector_pending WHERE provider = ? AND house = ? AND connection = ?", [provider, house, connection]);
  }

  atomically<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }
}
