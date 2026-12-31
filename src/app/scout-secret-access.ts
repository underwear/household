import { createHash } from "node:crypto";
import { z } from "zod";
import { formatAllowEntry } from "../core/network-policy";
import { isSourceManaged, type Secret } from "../core/secrets";
import type { House } from "../core/household";
import type { KeyValueStore } from "../infra/sqlite-store";
import { HouseholdError } from "../core/errors";

/*
 * "Scouts may use" (scouts v2.2 §1, amendments 4–6): the owner's record, per workspace, of the secrets a bot may name on
 * a Run card, kept in the database (`scouts.secret-access.v1.<workspace>`), never in household.yaml, so an older release
 * ignores it and a config save of one cannot drop it. Each entry binds the secret as it was when the owner allowed it
 * (`secretBinding`: its hosts, header, variable and source): a new value under the same binding is a rotation and keeps
 * it; any other change voids it, and the owner allows it again.
 */

/** Where workspaces' records are kept, each under its workspace's name. */
export const SCOUT_ACCESS_PREFIX = "scouts.secret-access.v1.";
/** The key a workspace's record is kept under. */
export const scoutAccessKey = (house: string) => `${SCOUT_ACCESS_PREFIX}${house}`;

/**
 * What a secret's authority is, as a digest: its hosts (in order of their text), its header, its variable, and where its
 * value comes from (a literal value is "value"; a credential source's marker names the source and account). Never its
 * value: rotating it keeps the binding (amendment 6).
 */
export function secretBinding(secret: Pick<Secret, "hosts" | "header" | "env" | "value">): string {
  const source = isSourceManaged(secret.value) ? secret.value : "value";
  const canonical = JSON.stringify({ hosts: secret.hosts.map(formatAllowEntry).sort(), header: secret.header.toLowerCase(), env: secret.env, source });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * The most entries a workspace's record holds (those of secrets deleted since count: made again, they are the same
 * authority). One more opt-in past it is refused in words, never made room for by dropping an earlier one.
 */
export const SCOUT_ACCESS_MAX = 4096;
const record = z.array(z.strictObject({ name: z.string().max(64), binding: z.string().regex(/^[a-f0-9]{64}$/), at: z.number().int().nonnegative() })).max(SCOUT_ACCESS_MAX);
export type ScoutAccessEntry = z.infer<typeof record>[number];

/** Why a secret can't be named on a scout's Run card, in the bot's words; none: it can. */
export type ScoutEligibility = { ok: true } | { ok: false; reason: string };

export class ScoutSecretAccess {
  private readonly now: () => number;
  constructor(private readonly store: KeyValueStore, now?: () => number) { this.now = now ?? Date.now; }

  /** The workspace's entries; an unreadable record is none (fails closed: nothing allowed). */
  entries(house: string): ScoutAccessEntry[] { return this.read(house) ?? []; }
  /** The workspace's entries as kept; undefined when its record can't be read (then nothing writes over it). */
  private read(house: string): ScoutAccessEntry[] | undefined {
    const raw = this.store.get(scoutAccessKey(house));
    if (raw === undefined) return [];
    try { const parsed = record.safeParse(JSON.parse(raw)); return parsed.success ? parsed.data : undefined; } catch { return undefined; }
  }
  /** The entries, for an edit: an unreadable record refuses it and stays as it is (for recovery), never read as none. */
  private editable(house: string): ScoutAccessEntry[] {
    const entries = this.read(house);
    if (!entries) throw new HouseholdError(`What scouts may use in workspace ${house} can't be read: nothing was changed, and the record is kept as it is`);
    return entries;
  }
  /** Written only as one the reader takes back: never a record that would read as none. */
  private write(house: string, entries: readonly ScoutAccessEntry[]): void {
    const checked = record.parse(entries);
    if (checked.length) this.store.set(scoutAccessKey(house), JSON.stringify(checked));
    else this.store.delete(scoutAccessKey(house));
  }

  /** Whether the owner allowed scouts this secret as it is now (its binding the one they allowed). */
  allowed(house: string, secret: Pick<Secret, "name" | "hosts" | "header" | "env" | "value">): boolean {
    const binding = secretBinding(secret);
    return this.entries(house).some((entry) => entry.name === secret.name && entry.binding === binding);
  }

  /**
   * Whether a bot may name `secret` for a scout now (amendment 5, `scoutEligible`): the owner allowed it with this very
   * binding, and its value is a literal (a credential source's never reaches a scout). None given: no such secret.
   */
  eligible(house: string, name: string, secret: Pick<Secret, "name" | "hosts" | "header" | "env" | "value"> | undefined, owner = false): ScoutEligibility {
    if (!secret) return { ok: false, reason: `no workspace secret is named ${name}` };
    if (isSourceManaged(secret.value)) return { ok: false, reason: `${name} comes from a credential source, which scouts never use` };
    // `owner`: said to the owner (their own start), not to a bot.
    if (!this.allowed(house, secret)) return { ok: false, reason: owner ? `scouts may not use ${name}: allow it in Secrets → Scouts may use (house secret scouts ${house} ${name} on)` : `your human has not allowed scouts to use ${name} (Secrets → Scouts may use)` };
    return { ok: true };
  }

  /**
   * Refused (thrown, in words) when "Scouts may use" could not be turned on for a secret named `name` now: the record
   * can't be read, or it is full. Asked before anything it goes with is saved (a new secret's "Scouts may use").
   */
  assertCanAllow(house: string, name: string): void {
    const rest = this.editable(house).filter((entry) => entry.name !== name);
    if (rest.length >= SCOUT_ACCESS_MAX) throw new HouseholdError(`Scouts may use ${SCOUT_ACCESS_MAX} secrets of workspace ${house} already (those deleted since count): turn it off for one first`);
  }

  /** The owner turns "Scouts may use" on (bound to the secret as it is now) or off. */
  set(house: string, secret: Pick<Secret, "name" | "hosts" | "header" | "env" | "value">, on: boolean): void {
    if (on) this.assertCanAllow(house, secret.name);
    const rest = this.editable(house).filter((entry) => entry.name !== secret.name);
    this.write(house, on ? [...rest, { name: secret.name, binding: secretBinding(secret), at: this.now() }] : rest);
    if (!on) this.withdrawn(house, secret.name);
  }

  /** Who hears of a permission withdrawn (turned off, or void), as it is written: the runs using it (`Scouts.withdraw`). */
  private readonly withdrawals: ((house: string, name: string) => void)[] = [];
  onWithdraw(listener: (house: string, name: string) => void): void { this.withdrawals.push(listener); }
  private withdrawn(house: string, name: string): void {
    for (const listener of this.withdrawals) { try { listener(house, name); } catch { /* the next placement drops it too */ } }
  }

  /**
   * Entries the workspace's secrets no longer match, voided (amendment 6): a secret that is there with another binding
   * (its hosts, header, variable or source changed) loses its opt-in for good, and the owner allows it again. One that
   * is gone keeps its entry: made again exactly as it was, it is the same authority (a rotation). Returns the names voided.
   */
  voidStale(house: string, secrets: readonly Pick<Secret, "name" | "hosts" | "header" | "env" | "value">[]): string[] {
    // An unreadable record allows nothing already: left as it is.
    const entries = this.read(house);
    if (!entries) return [];
    const voided = entries.filter((entry) => { const now = secrets.find((secret) => secret.name === entry.name); return !!now && secretBinding(now) !== entry.binding; });
    if (voided.length) this.write(house, entries.filter((entry) => !voided.includes(entry)));
    for (const entry of voided) this.withdrawn(house, entry.name);
    return voided.map((entry) => entry.name);
  }

  /** A workspace removed: its record goes with it (one made again under its name starts with none). */
  forget(house: string): void { this.store.delete(scoutAccessKey(house)); }

  /**
   * The records brought in line with a config as written (`houses`), after every durable edit: an entry whose secret is
   * bound otherwise now is void (`voidStale`), and the record of a workspace no longer there goes (`forget`; `recorded`:
   * the keys kept now, `SCOUT_ACCESS_PREFIX`). A secret rotated in place keeps its entry. Returns the opt-ins voided.
   */
  follow(houses: readonly Pick<House, "name" | "secrets">[], recorded: readonly string[]): { house: string; name: string }[] {
    const voided = houses.flatMap((house) => this.voidStale(house.name, house.secrets ?? []).map((name) => ({ house: house.name, name })));
    for (const key of recorded) { const name = key.slice(SCOUT_ACCESS_PREFIX.length); if (key.startsWith(SCOUT_ACCESS_PREFIX) && !houses.some((house) => house.name === name)) this.forget(name); }
    return voided;
  }
}
