import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { ApprovalBlob, ApprovalBlobInfo } from "../core/approval-records";
import { privateFiles } from "./sqlite-store";

/*
 * What waiting approvals carry (a file to upload, a composed email): bytes, kept apart from the database in a file of
 * their own (p2-design.md §3). Not in any backup or export (which carry only the database's snapshot), its owner's
 * alone, its journal bounded. A record's blobs go once it ends; what no open record holds is swept at the start and
 * daily, and the freed pages given back.
 */

/** The blobs' file, in the state dir. */
export const approvalBlobsFile = (stateDir: string) => join(stateDir, "approval-blobs.db");

/** How large the blobs' write-ahead log may stay after a checkpoint. */
const JOURNAL_LIMIT = 64 * 1024 * 1024;

/** The blobs' schema, step by step (`PRAGMA user_version` counts them). Append only. */
const STEPS: readonly string[] = [
  `CREATE TABLE blobs (approval TEXT NOT NULL, seq INTEGER NOT NULL, name TEXT, type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (approval, seq))`,
];

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export class ApprovalBlobStore {
  private readonly db: Database;
  /** Its files that could not be made its owner's alone (`privateFiles`), one line each. */
  readonly fileWarnings: readonly string[];

  constructor(path: string) {
    const file = path !== ":memory:";
    this.fileWarnings = file ? privateFiles(path) : [];
    this.db = new Database(path, { create: true, strict: true });
    this.db.run("PRAGMA busy_timeout = 5000");
    // Before its first table: a new file frees pages on `incremental_vacuum` (an existing one keeps its mode).
    this.db.run("PRAGMA auto_vacuum = INCREMENTAL");
    if (file) this.db.run("PRAGMA journal_mode = WAL");
    this.db.run(`PRAGMA journal_size_limit = ${JOURNAL_LIMIT}`);
    this.db.run("PRAGMA synchronous = FULL");
    this.db.transaction(() => {
      const { user_version: version } = this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
      if (version > STEPS.length) throw new Error(`${path} is from a newer Household (blobs ${version}); update Household`);
      for (const step of STEPS.slice(version)) this.db.run(step);
      this.db.run(`PRAGMA user_version = ${STEPS.length}`);
    }).immediate();
  }

  /**
   * The record's blobs, in order, each checked against its size and hash first: none is kept that is not what it says.
   * Once only: a record's blobs never change (what the owner approved is what is sent); one that has some is refused.
   */
  put(approval: string, blobs: readonly ApprovalBlob[]): void {
    for (const [seq, blob] of blobs.entries()) {
      if (blob.bytes.length !== blob.size || sha256(blob.bytes) !== blob.sha256) throw new Error(`blob ${seq} of approval ${approval} is not what it says (size or sha256)`);
    }
    this.db.transaction(() => {
      if (this.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM blobs WHERE approval = ?").get(approval)!.n > 0) throw new Error(`approval ${approval} has its blobs already: they never change`);
      for (const [seq, blob] of blobs.entries()) {
        this.db.run("INSERT INTO blobs (approval, seq, name, type, size, sha256, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)", [approval, seq, blob.name ?? null, blob.type, blob.size, blob.sha256, blob.bytes]);
      }
    }).immediate();
  }

  /** The record's blobs, in order, as kept. */
  get(approval: string): ApprovalBlob[] {
    return this.db.query<{ name: string | null; type: string; size: number; sha256: string; bytes: Uint8Array }, [string]>("SELECT name, type, size, sha256, bytes FROM blobs WHERE approval = ? ORDER BY seq").all(approval)
      .map(({ name, type, size, sha256: hash, bytes }) => ({ ...(name !== null ? { name } : {}), type, size, sha256: hash, bytes: new Uint8Array(bytes) }));
  }

  /** Whether exactly these blobs (by their name, type, size and hash, in order) are all kept for the record. */
  holds(approval: string, infos: readonly ApprovalBlobInfo[]): boolean {
    const kept = this.db.query<{ name: string | null; type: string; size: number; sha256: string }, [string]>("SELECT name, type, size, sha256 FROM blobs WHERE approval = ? ORDER BY seq").all(approval);
    return kept.length === infos.length && kept.every((row, at) => {
      const info = infos[at]!;
      return (row.name ?? undefined) === info.name && row.type === info.type && row.size === info.size && row.sha256 === info.sha256;
    });
  }

  delete(approval: string): void {
    this.db.run("DELETE FROM blobs WHERE approval = ?", [approval]);
  }

  /** The bytes kept now, of every record (or of those `of` names). */
  bytes(of?: readonly string[]): number {
    if (of === undefined) return this.db.query<{ total: number | null }, []>("SELECT SUM(size) AS total FROM blobs").get()?.total ?? 0;
    return of.reduce((total, approval) => total + (this.db.query<{ total: number | null }, [string]>("SELECT SUM(size) AS total FROM blobs WHERE approval = ?").get(approval)?.total ?? 0), 0);
  }

  /** Every blob of a record not in `open` dropped, then the freed pages given back; the records whose blobs went. */
  sweep(open: readonly string[]): string[] {
    const keep = new Set(open);
    const gone = this.db.query<{ approval: string }, []>("SELECT DISTINCT approval FROM blobs").all().map(({ approval }) => approval).filter((approval) => !keep.has(approval));
    this.db.transaction(() => { for (const approval of gone) this.db.run("DELETE FROM blobs WHERE approval = ?", [approval]); }).immediate();
    this.db.run("PRAGMA incremental_vacuum");
    return gone;
  }

  /** Pages of the file now free (what `incremental_vacuum` gives back). */
  freePages(): number {
    return this.db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()?.freelist_count ?? 0;
  }

  close(): void {
    this.db.close();
  }
}
