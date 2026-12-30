import { createHash } from "node:crypto";
import { z } from "zod";
import { formatAllowEntry } from "../core/network-policy";
import { isSourceManaged, type Secret } from "../core/secrets";
import type { KeyValueStore } from "../infra/sqlite-store";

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

const record = z.array(z.strictObject({ name: z.string().max(64), binding: z.string().regex(/^[a-f0-9]{64}$/), at: z.number().int().nonnegative() })).max(512);
export type ScoutAccessEntry = z.infer<typeof record>[number];

/** Why a secret can't be named on a scout's Run card, in the bot's words; none: it can. */
export type ScoutEligibility = { ok: true } | { ok: false; reason: string };

export class ScoutSecretAccess {
  private readonly now: () => number;
  constructor(private readonly store: KeyValueStore, now?: () => number) { this.now = now ?? Date.now; }

  /** The workspace's entries; an unreadable record is none (fails closed: nothing allowed). */
  entries(house: string): ScoutAccessEntry[] {
    const raw = this.store.get(scoutAccessKey(house));
    if (raw === undefined) return [];
    try { const parsed = record.safeParse(JSON.parse(raw)); return parsed.success ? parsed.data : []; } catch { return []; }
  }
  private write(house: string, entries: readonly ScoutAccessEntry[]): void {
    if (entries.length) this.store.set(scoutAccessKey(house), JSON.stringify(entries));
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
  eligible(house: string, name: string, secret: Pick<Secret, "name" | "hosts" | "header" | "env" | "value"> | undefined): ScoutEligibility {
    if (!secret) return { ok: false, reason: `no workspace secret is named ${name}` };
    if (isSourceManaged(secret.value)) return { ok: false, reason: `${name} comes from a credential source, which scouts never use` };
    if (!this.allowed(house, secret)) return { ok: false, reason: `your human has not allowed scouts to use ${name} (Secrets → Scouts may use)` };
    return { ok: true };
  }

  /** The owner turns "Scouts may use" on (bound to the secret as it is now) or off. */
  set(house: string, secret: Pick<Secret, "name" | "hosts" | "header" | "env" | "value">, on: boolean): void {
    const rest = this.entries(house).filter((entry) => entry.name !== secret.name);
    this.write(house, on ? [...rest, { name: secret.name, binding: secretBinding(secret), at: this.now() }] : rest);
  }

  /**
   * Entries the workspace's secrets no longer match, voided (amendment 6): a secret that is there with another binding
   * (its hosts, header, variable or source changed) loses its opt-in for good, and the owner allows it again. One that
   * is gone keeps its entry: made again exactly as it was, it is the same authority (a rotation). Returns the names voided.
   */
  voidStale(house: string, secrets: readonly Secret[]): string[] {
    const entries = this.entries(house);
    const voided = entries.filter((entry) => { const now = secrets.find((secret) => secret.name === entry.name); return !!now && secretBinding(now) !== entry.binding; });
    if (voided.length) this.write(house, entries.filter((entry) => !voided.includes(entry)));
    return voided.map((entry) => entry.name);
  }

  /** A workspace removed: its record goes with it (one made again under its name starts with none). */
  forget(house: string): void { this.store.delete(scoutAccessKey(house)); }
}
