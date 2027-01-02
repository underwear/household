import { randomUUID } from "node:crypto";

/*
 * Lives of plugin sign-in keys (p68-design.md §3.2, A8): what a store handle, a lease and a publication are bound to.
 * - A life is minted only by a full reload, from a read of this table taken before household.yaml was read (`read`),
 *   carried as what that reload applied: never over a name fenced, suspended, held at the start, or changed since the
 *   read (each such name wakes the next full reload). Partial jobs mint nothing: they use the bindings there are.
 * - Every sign-in key of a store household.yaml has gets one, placed or not; a key gone, or whose marker changed (a hand
 *   edit), has its life revoked (terminal) and the new marker a new one.
 * - A life is `live`, `suspended` (by exactly one owner: a removal whose edit is undecided), or `revoked`. A live one may
 *   be `withheld`: its key's value is served to no one (a pending or foreign candidate, a pair that doesn't match its
 *   marker, evidence a crash left), and only a verify-only lease is given while a candidate waits.
 * - `rev`, the publication revision, moves on candidate entry, on every change of the canonical file (a promotion, an
 *   add's install) and on every change of state: a publication, withdrawal or write staged under an older revision or
 *   life is ignored, and the gateway's copy of the key is dropped in the same step (`changed`).
 */

export type Withheld = "pending" | "foreign" | "mismatch" | "incomplete" | "diverged";

export interface Life {
  readonly id: string;
  readonly source: string;
  readonly key: string;
  /** The key's value as household.yaml had it when the life was minted (its marker). */
  readonly marker: string;
  state: "live" | "suspended" | "revoked";
  withheld?: Withheld;
  rev: number;
  /** The one operation a suspension is of. */
  suspendedBy?: string;
  /** This table's version when the life last changed. */
  version: number;
}

/** What a full reload read of the table before it read household.yaml (`SigninLives.read`). */
export interface LivesRead { readonly version: number; readonly names: ReadonlyMap<string, number> }

/** A sign-in key of a store as household.yaml has it now: its source, name and value (marker). */
export interface StoreKey { source: string; key: string; marker: string }

const at = (source: string, key: string) => `${source}\n${key}`;

export class SigninLives {
  private readonly table = new Map<string, Life>();
  private version = 0;
  private readonly listeners = new Set<(life: Life) => void>();
  /** Names a full reload skipped (fenced, suspended, held, changed since its read): the next one is woken for them. */
  private skipped = false;

  /** Hears each change of a life (its state, withholding, revision): the gateway drops what it no longer may serve. */
  onChange(listener: (life: Life) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** The table as a full reload reads it before household.yaml (its version, and each name's). */
  read(): LivesRead {
    return { version: this.version, names: new Map([...this.table].map(([name, life]) => [name, life.version])) };
  }

  /** Life of `source`'s key `key` now (revoked ones too, until replaced). */
  of(source: string, key: string): Life | undefined { return this.table.get(at(source, key)); }

  /** Every life now. */
  all(): Life[] { return [...this.table.values()]; }

  /** Whether the last full reload skipped a name (the next one should be woken). */
  takeSkipped(): boolean { const was = this.skipped; this.skipped = false; return was; }

  private touch(life: Life): void {
    life.version = ++this.version;
    for (const listener of [...this.listeners]) { try { listener(life); } catch { /* a listener's failure is never the change's */ } }
  }

  /**
   * A full reload's reconciliation (§3.2): `keys`, every sign-in key of a store household.yaml has; `blocked(name)`,
   * whether a name may not be minted over now (fenced, held at the start); `withheld(key)`, what its store says of it
   * (asked for a life about to be minted). Lives of keys no longer there, or whose marker changed, are revoked.
   */
  async reconcile(read: LivesRead, keys: readonly StoreKey[], blocked: (key: string) => boolean, withheld: (key: StoreKey) => Promise<Withheld | undefined>, held: (key: string) => boolean = () => false): Promise<void> {
    // A name held for good (stuck, or its store unavailable) is left without waking another reload: what releases it
    // wakes one itself (round 3 #7: no reload loop over it).
    const skip = (key: string) => { if (!held(key)) this.skipped = true; };
    // What this reconciliation changed itself is no change since its read.
    const own = new Map<string, number>();
    const changedSince = (name: string) => { const now = this.table.get(name)?.version ?? 0; return now !== (read.names.get(name) ?? 0) && now !== own.get(name); };
    const wanted = new Map(keys.map((key) => [at(key.source, key.key), key]));
    for (const [name, life] of this.table) {
      if (life.state === "revoked" || wanted.get(name)?.marker === life.marker) continue;
      if (blocked(life.key) || life.state === "suspended" || changedSince(name)) { skip(life.key); continue; }
      this.revoke(life.source, life.key);
      own.set(name, life.version);
    }
    for (const [name, key] of wanted) {
      const life = this.table.get(name);
      if (life && life.state !== "revoked" && life.marker === key.marker) continue;
      if (blocked(key.key) || life?.state === "suspended" || changedSince(name)) { skip(key.key); continue; }
      let state: Withheld | undefined;
      try { state = await withheld(key); } catch { this.skipped = true; continue; }
      // Changed while its store was read (a removal, another reload): left for the next one.
      if (changedSince(name) || blocked(key.key)) { this.skipped = true; continue; }
      this.mint(key, state);
    }
  }

  private mint(key: StoreKey, withheld: Withheld | undefined): Life {
    const life: Life = { id: randomUUID(), source: key.source, key: key.key, marker: key.marker, state: "live", rev: 1, version: 0, ...(withheld ? { withheld } : {}) };
    this.table.set(at(key.source, key.key), life);
    this.touch(life);
    return life;
  }

  /** Whether `life` (an id) is the current, not revoked life of the key. */
  isCurrent(source: string, key: string, life: string): boolean {
    const now = this.of(source, key);
    return now !== undefined && now.id === life && now.state !== "revoked";
  }

  /** Whether a value read under (`life`, `rev`) may be served now: that very life, live, not withheld, its revision current. */
  publishable(source: string, key: string, life: unknown, rev: unknown): boolean {
    const now = this.of(source, key);
    return now !== undefined && now.id === life && now.rev === rev && now.state === "live" && now.withheld === undefined;
  }

  /** The revision moves on (candidate entry, canonical change), with what is withheld now: the gateway drops its copy. */
  bump(source: string, key: string, withheld?: Withheld | null): Life | undefined {
    const life = this.of(source, key);
    if (!life || life.state === "revoked") return undefined;
    life.rev += 1;
    if (withheld === null) delete life.withheld;
    else if (withheld !== undefined) life.withheld = withheld;
    this.touch(life);
    return life;
  }

  /** Suspended by operation `owner` (a removal's publishing): nothing is served meanwhile. One owner per suspension. */
  suspend(source: string, key: string, owner: string): boolean {
    const life = this.of(source, key);
    if (!life || life.state !== "live") return false;
    life.state = "suspended";
    life.suspendedBy = owner;
    life.rev += 1;
    this.touch(life);
    return true;
  }

  /** The suspension of operation `owner` lifted (its removal refused): only by that owner. */
  resume(source: string, key: string, owner: string): boolean {
    const life = this.of(source, key);
    if (!life || life.state !== "suspended" || life.suspendedBy !== owner) return false;
    life.state = "live";
    delete life.suspendedBy;
    life.rev += 1;
    this.touch(life);
    return true;
  }

  /** Revoked, for good: no handle, lease or publication of it counts any more. */
  revoke(source: string, key: string): void {
    const life = this.of(source, key);
    if (!life || life.state === "revoked") return;
    life.state = "revoked";
    delete life.suspendedBy;
    life.rev += 1;
    this.touch(life);
  }
}
