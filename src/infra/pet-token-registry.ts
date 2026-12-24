import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AMBIGUOUS_PLACEMENT, PET_TOKEN_HEADER, type Caller, type PetIdentity, type PetTokenIdentity } from "../core/egress";
import { HouseholdError } from "../core/errors";
import { NAME_PATTERN, PET_NAME_PATTERN } from "../core/names";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const identityKey = ({ house, pet }: PetIdentity) => `${house}/${pet}`;
const validPet = (pet: PetIdentity) => typeof pet.house === "string" && typeof pet.pet === "string" && NAME_PATTERN.test(pet.house) && PET_NAME_PATTERN.test(pet.pet);
export const hashPetToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Strictly parses capability headers; an explicit malformed credential is never an IP identity. */
export function petTokenFrom(caller: Caller): { present: boolean; token?: string } {
  const direct = caller.header(PET_TOKEN_HEADER);
  const proxy = caller.header("proxy-authorization");
  let proxied: string | undefined;
  if (proxy !== undefined) {
    const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(proxy);
    if (!match) return { present: true };
    const decoded = Buffer.from(match[1]!, "base64");
    if (decoded.toString("base64") !== match[1]) return { present: true };
    const text = decoded.toString("utf8");
    if (!text.startsWith("household:")) return { present: true };
    proxied = text.slice("household:".length);
    if (!TOKEN.test(proxied)) return { present: true };
  }
  if (direct !== undefined && !TOKEN.test(direct)) return { present: true };
  if (direct !== undefined && proxied !== undefined && direct !== proxied) return { present: true };
  const token = direct ?? proxied;
  return token === undefined ? { present: false } : { present: true, token };
}

/** A token as the registry keeps it: whose, the raw value, and the placement it was issued for (none: from before placements). */
interface Issued { house: string; pet: string; token: string; placement?: string }

/**
 * An identity the gateway is to publish, with the placement its token is to be issued for and, when its runtime
 * records one, the placement its VM was launched for (`recorded`: metadata Household wrote and the VM cannot change).
 */
export interface WantedToken extends PetIdentity { placement?: string; recorded?: string; fresh?: true }

/** The registry as a publication would leave it: what to publish, and `commit` to make it the registry's. */
export interface StagedTokens { entries: PetTokenIdentity[]; commit(): void }

const mint = (): string => randomBytes(32).toString("base64url");

/** Single daemon writer. Only this host file contains raw capabilities; policy carries their digests. */
export class PetTokenRegistry {
  private pets = new Map<string, Issued>();
  constructor(private readonly path: string) {
    if (!existsSync(path)) return;
    try {
      if (!lstatSync(path).isFile()) throw new Error();
      const data = JSON.parse(readFileSync(path, "utf8"));
      if (data.version !== 1 || !Array.isArray(data.pets)) throw new Error();
      const seen = new Set<string>();
      for (const entry of data.pets) {
        if (!entry || !validPet(entry) || typeof entry.token !== "string" || !TOKEN.test(entry.token) || this.pets.has(identityKey(entry)) || seen.has(entry.token)) throw new Error();
        if (entry.placement !== undefined && typeof entry.placement !== "string") throw new Error();
        this.pets.set(identityKey(entry), { house: entry.house, pet: entry.pet, token: entry.token, ...(entry.placement === undefined ? {} : { placement: entry.placement }) }); seen.add(entry.token);
      }
      chmodSync(path, 0o600);
    } catch { throw new HouseholdError("bot capability registry is invalid; its credentials were not loaded"); }
  }

  tokenFor(identity: PetIdentity): string {
    if (!validPet(identity)) throw new HouseholdError("invalid bot identity for capability registry");
    const key = identityKey(identity);
    const current = this.pets.get(key);
    if (current) return current.token;
    const token = mint();
    const next = new Map(this.pets).set(key, { house: identity.house, pet: identity.pet, token });
    this.save(next); this.pets = next; return token;
  }

  /**
   * The registry as publishing exactly `wanted` would leave it, not applied until `commit` (which writes it first, and
   * changes nothing when that fails). Removed pets lose their capability permanently. Each token is issued for one
   * placement:
   * - a name now placed otherwise than its token was issued for gets a new token, so the old one (in an old VM a
   *   failed replacement left running) names nothing;
   * - a name wanted under two placements at once gets a new one issued for `AMBIGUOUS_PLACEMENT`, which no agent has,
   *   and another once it has one placement again;
   * - a token from before placements is kept only when its VM's recorded placement is the one wanted, and issued anew
   *   otherwise;
   * - one asked `fresh` (its old VM was just deleted: a replacement never inherits that VM's token) is issued anew.
   */
  stage(wanted: WantedToken[]): StagedTokens {
    if (!wanted.every(validPet)) throw new HouseholdError("invalid bot identity for capability registry");
    const names = new Set(wanted.map(identityKey));
    const next = new Map([...this.pets].filter(([key]) => names.has(key)).map(([key, issued]) => [key, { ...issued }]));
    let changed = next.size !== this.pets.size;
    const placements = new Map<string, string | undefined>(), recorded = new Map<string, string | undefined>();
    const fresh = new Set(wanted.filter((pet) => pet.fresh).map(identityKey));
    for (const pet of wanted) {
      const key = identityKey(pet);
      placements.set(key, !placements.has(key) || placements.get(key) === pet.placement ? pet.placement : AMBIGUOUS_PLACEMENT);
      recorded.set(key, !recorded.has(key) || recorded.get(key) === pet.recorded ? pet.recorded : undefined);
    }
    const unique = [...new Map(wanted.map(pet => [identityKey(pet), pet])).values()];
    const entries = unique.map(({ house, pet }) => {
      const key = identityKey({ house, pet }), placement = placements.get(key), current = next.get(key);
      const kept = current !== undefined && !fresh.has(key) && (current.placement === placement || current.placement === undefined && (placement === undefined || placement !== AMBIGUOUS_PLACEMENT && recorded.get(key) === placement));
      if (!kept) { next.set(key, { house, pet, token: mint(), ...(placement === undefined ? {} : { placement }) }); changed = true; }
      else if (current.placement !== placement) { current.placement = placement; changed = true; }
      const issued = next.get(key)!;
      return { house, pet, sha256: hashPetToken(issued.token), ...(issued.placement === undefined ? {} : { placement: issued.placement }) };
    });
    return { entries, commit: () => { if (!changed) return; this.save(next); this.pets = next; } };
  }

  /**
   * The identities' tokens gone for good, written before it returns (a failure throws, changing nothing): what a
   * deletion does before its VM goes, so that no restart can hand a deleted agent's token to one made under its name.
   */
  revoke(identities: readonly PetIdentity[]): void {
    const names = new Set(identities.map(identityKey));
    if (![...this.pets.keys()].some((key) => names.has(key))) return;
    const next = new Map([...this.pets].filter(([key]) => !names.has(key)));
    this.save(next); this.pets = next;
  }

  /** Every raw token the registry holds now: what a log must never quote. */
  values(): string[] { return [...this.pets.values()].map(({ token }) => token); }

  /** Publish exactly the wanted identities at once (`stage`, then `commit`). */
  entries(wanted: WantedToken[]): PetTokenIdentity[] {
    const staged = this.stage(wanted);
    staged.commit();
    return staged.entries;
  }

  private save(pets: Map<string, Issued>): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    if (lstatSync(this.path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new HouseholdError("bot capability registry must be a plain file");
    const tmp = `${this.path}.${randomBytes(8).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, pets: [...pets.values()] }) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, this.path);
  }
}
