import { CLOCK, type Clock } from "../core/clock";
import { offPublic, reaches, type PetGrant } from "../core/egress";
import { HouseholdError } from "../core/errors";
import type { AllowEntry, NetworkPolicy } from "../core/network-policy";
import { parseIpv4 } from "../core/cidr";
import { canonicalAddress, isCloudMetadataAddress, isLanAddress, isPublicAddress } from "../core/private-address";
import { carriesAnyHouseholdTag } from "../core/tags";
import type { Screened } from "../infra/public-resolve";
import type { KeyValueStore } from "../infra/sqlite-store";
import type { Admission, OwnerCard } from "./chat";
import { cardText, html } from "../core/card";

export const NETWORK_CHOICES = [["Allow 15 min"], ["Allow forever"], ["Deny"]];
/** An approval for good is asked again first, on the same card: it is written into the house's config. */
export const CONFIRM_CHOICES = [["Yes, forever"], ["Cancel"]];
export const NETWORK_TTL_MS = 15 * 60_000;
/** An endpoint as people say it: the port only when it is not HTTPS's. */
const shown = (domain: string, port: number) => (port === 443 ? domain : `${domain}:${port}`);
const STATE_KEY = "network.temporary-grants.v1";
const WAIT_MS = 5 * 60_000;

/** A temporary grant: for one pet only, to the addresses its owner was shown (public, or on the local network) and to no other. */
export interface TemporaryGrant {
  house: string;
  pet: string;
  domain: string;
  port: number;
  /** What the domain resolved to when the pet asked, canonical: the only addresses the grant reaches. */
  addresses: string[];
  reason: string;
  expiresAt: number;
}

export type NetworkRequestResult = {
  domain: string;
  port: number;
  /** `refused`: the domain resolves to this machine or a reserved address, so no owner is asked; `unresolvable`: it resolves to none. */
  status: "temporary" | "permanent" | "permanent-pending" | "denied" | "refused" | "unresolvable" | "cancelled" | "timeout" | "already-allowed" | "unavailable" | "busy" | "failed";
  expiresAt?: number;
  message?: string;
};

/** What the owner decided of a request. */
type NetworkDecision = "temporary" | "permanent" | "denied";

/** Where an owner's card for a request is: its three answers, the question before an approval for good, or decided. */
export type NetworkStep = { step: "initial" } | { step: "confirming" } | { step: "resolved"; decision: NetworkDecision };

/** What a decision is called under the card: the answer it was. */
const DECIDED: Record<NetworkDecision, string> = { temporary: NETWORK_CHOICES[0]![0]!, permanent: NETWORK_CHOICES[1]![0]!, denied: NETWORK_CHOICES[2]![0]! };

/**
 * The owner's card for a request (`text`, HTML): "Allow 15 min" and "Deny" decide at once; "Allow forever" asks
 * again, and "Cancel" goes back to the three answers.
 */
export function networkCard(text: string, endpoint: string, scout = false, lan = false): OwnerCard<NetworkStep> {
  const resolved = (decision: NetworkDecision): NetworkStep => ({ step: "resolved", decision });
  return {
    text,
    format: "html",
    start: { step: "initial" },
    view: (state) => {
      // A scout's grant lasts for its run: no "forever" (its network is the one its Run card approved).
      if (state.step === "initial") return { choices: scout ? [NETWORK_CHOICES[0]!, NETWORK_CHOICES[2]!] : NETWORK_CHOICES, text };
      if (state.step === "confirming") return { choices: CONFIRM_CHOICES, text: cardText({ title: `Allow ${html(endpoint)} for good?`, note: lan ? "Every bot in the workspace can reach this address on your local network until you remove it from the allowlist." : "Every bot in the workspace can reach it until you remove it from the allowlist." }) };
      return { outcome: DECIDED[state.decision] };
    },
    press: (state, index) => {
      if (state.step === "initial") return (scout ? [resolved("temporary"), resolved("denied")] : [resolved("temporary"), { step: "confirming" } as const, resolved("denied")])[index] ?? state;
      if (state.step === "confirming") return [resolved("permanent"), { step: "initial" } as const][index] ?? state;
      return state;
    },
  };
}

/** What a bot is told when its workspace is paused as its owner decides: that, never why. */
const PAUSED = "Your workspace is paused, so nothing was granted. Ask your human: once it runs again, ask for the host again.";

/**
 * A temporary grant an approval stages for the one publication that validates it (its workspace, bot and entry), which
 * takes it in its own step: it asks `stillAsked` synchronously right before, `keep`s it (saved, then in force for every
 * publication), publishes, and `drop`s it again if that publication fails. Nothing else ever carries it.
 */
export interface StagedGrant extends PetGrant {
  house: string;
  /** Its request not cancelled, the bot that asked still the live one under its name, and still admitted (B9's fence). */
  stillAsked(): boolean;
  /** Saved, then in force; one that cannot be saved throws, nothing of it kept anywhere. */
  keep(): void;
  /** Taken back (its publication failed): neither in force nor saved. */
  drop(): void;
}

export interface NetworkRequestOptions {
  store: KeyValueStore;
  /** Current effective policy, including the agent's hosts; undefined when the house or pet no longer exists. */
  policy(house: string, pet: string): NetworkPolicy | undefined;
  petTitle(house: string, pet: string): string;
  /** Where a domain resolves (`screenHost`, the local network let through and marked `lan`), refused when on this machine or a reserved range, within a deadline. */
  screen(domain: string): Promise<Screened>;
  /** Household's card (`networkCard`): only its owner moves it; it resolves to its decided step, undefined on abort/disconnection. */
  choose(house: string, pet: string, card: OwnerCard<NetworkStep>, signal: AbortSignal, at?: Admission): Promise<NetworkStep | undefined>;
  /** Tells the pet's owner, in its chat, of a request Household refused without asking. */
  notice(house: string, pet: string, text: string, at?: Admission): Promise<void>;
  /**
   * The asking bot as it asks, bound (its live incarnation, its admission): the check holds while both still do. What a
   * grant staged for it asks right before it is kept, so a bot deleted (or revoked) meanwhile gets nothing.
   */
  bind?(house: string, pet: string): () => boolean;
  /** Where the card and notices of a request belong, taken as the bot asks (`Chat.admission`): never a turn that starts while its address is checked. */
  admit?(house: string, pet: string): Admission;
  /**
   * Persist the exact domain:port pair, including the default port, as a grant: it reaches public addresses only.
   * `lan`: a local network address the owner approved, kept as their own allowlist entry.
   */
  permanent(house: string, endpoint: string, pet?: string, lan?: boolean): Promise<void>;
  /**
   * Whether the workspace is paused, by its config as read now (its config cannot apply: its bots wait): asked as the
   * owner's decision is taken, before anything is written or granted. A paused workspace's bot is granted nothing.
   */
  paused?(house: string): Promise<boolean>;
  /** Scouts ask before DNS so an unapproved hostname cannot exfiltrate data. */
  deferScreen?(house:string,pet:string):boolean;
  /** More of what the owner should know on the card (HTML facts), for this pet: a scout run says its secrets stay as approved. */
  facts?(house: string, pet: string): string[];
  /** The owner allowed the request (for 15 minutes or for good), before anything is applied. */
  allowed?(house: string, pet: string): void;
  /**
   * Apply effective policies immediately; expiry calls the same seam. Reject when application failed. Resolves to the
   * workspaces that publication found paused (by the config it read): their grants were not published. `staged`: a new
   * grant that publication alone is to carry (and validate): no other publication sees it before it is accepted.
   */
  changed(staged?: StagedGrant): Promise<ReadonlySet<string> | void>;
  clock?: Clock;
  waitMs?: number;
}

/** The local names a request may name: a device on the owner's network. Never `localhost` or `*.internal` (this machine, a VM's host, cloud metadata). */
const LAN_NAME = /\.(?:local|lan|home|localdomain)$/;

/** Whether a request's domain is an address on the local network, written as one (`192.168.1.20`). */
export const isLanLiteral = (domain: string) => parseIpv4(domain) !== undefined && canonicalAddress(domain) === domain && isLanAddress(domain);

/**
 * A request grants one exact DNS name, or one IPv4 address on the local network (a printer, a NAS); config's
 * wildcard syntax and public IP addresses are deliberately unavailable.
 */
export function requestDomain(value: string): string {
  const domain = value.trim().toLowerCase();
  if (isLanLiteral(domain) && !/[\x00-\x1f\x7f-\x9f]/.test(value)) return domain;
  const labels = domain.split(".");
  const valid = domain.length <= 253 && labels.length >= 2 && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  const tld = /^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(labels.at(-1)!);
  const reserved = /(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|test|invalid|example)$/.test(domain) && !LAN_NAME.test(domain);
  if (!valid || !tld || /[\x00-\x1f\x7f-\x9f]/.test(value) || carriesAnyHouseholdTag(domain) || reserved) {
    throw new HouseholdError("domain must be an exact DNS name (ASCII/punycode) or an IPv4 address on the local network (such as 192.168.1.20), without a URL, wildcard, port or trailing dot; not a public IP address, localhost or a reserved name");
  }
  return domain;
}

/** Ports are independent from the domain and never accept strings, ranges or coercion. */
export function requestPort(value: unknown = 443): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new HouseholdError("port must be an integer from 1 to 65535");
  }
  return value;
}

function requestReason(value: string): string {
  const reason = value.trim();
  if (!reason || reason.length > 600 || /[\x00-\x1f\x7f-\x9f]/.test(value) || carriesAnyHouseholdTag(value)) {
    throw new HouseholdError("reason must explain what the domain is and why it is needed, in 1–600 characters without control characters or Household tags");
  }
  return reason;
}

/** Addresses a grant may be pinned to: some, each public or on the local network (never cloud metadata), and canonical (as `screenHost` gives them). */
function pinnable(addresses: unknown): addresses is string[] {
  return Array.isArray(addresses) && addresses.length > 0 && addresses.length <= 64 &&
    addresses.every((address) => typeof address === "string" && (isPublicAddress(address) || isLanAddress(address)) && !isCloudMetadataAddress(address) && canonicalAddress(address) === address);
}

/** A grant as the gateway allows it: its pet's, until its deadline, to its own addresses only. */
const grantEntry = ({ domain, port, expiresAt, addresses }: TemporaryGrant): AllowEntry => ({ host: domain, port, expiresAt, reach: { pinned: [...addresses] } });

const sameGrant = (grant: TemporaryGrant, house: string, pet: string, domain: string, port: number) =>
  grant.house === house && grant.pet === pet && grant.domain === domain && grant.port === port;

/**
 * Owner decisions and durable temporary grants, each for the one pet that asked. A domain is resolved before its
 * owner is asked: one that leads to this machine or a reserved range is refused outright, one on the local network
 * is asked about as such, and a temporary grant reaches only the addresses the owner was shown.
 */
export class NetworkRequests {
  private readonly clock: Clock;
  private grants: TemporaryGrant[] = [];
  private readonly pending = new Map<string, { house: string; pet: string; reason: string; controller: AbortController; result: Promise<NetworkRequestResult> }>();
  private cancelExpiry?: () => void;
  private stopped = false;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: NetworkRequestOptions) {
    this.clock = options.clock ?? CLOCK;
    try {
      const saved: unknown = JSON.parse(options.store.get(STATE_KEY) ?? "[]");
      if (Array.isArray(saved)) this.grants = saved.map((entry) => {
        // v1 originally implied 443; malformed explicit ports must still fail closed.
        return entry && typeof entry === "object" ? { ...entry, port: entry.port === undefined ? 443 : entry.port } : entry;
      }).filter((entry): entry is TemporaryGrant => {
        try {
          return typeof entry?.house === "string" && typeof entry?.pet === "string" && typeof entry?.domain === "string" &&
            requestDomain(entry.domain) === entry.domain && requestPort(entry.port) === entry.port && typeof entry.reason === "string" && requestReason(entry.reason) === entry.reason &&
            // A grant without the addresses it was screened at (saved before they were kept) reaches nothing.
            pinnable(entry.addresses) &&
            Number.isSafeInteger(entry.expiresAt) && entry.expiresAt > this.clock.now() && entry.expiresAt <= this.clock.now() + NETWORK_TTL_MS;
        } catch { return false; }
      }).slice(0, 1000);
    } catch { /* Unreadable state grants nothing. */ }
  }

  /** Restore grants only after the policy application callback is ready. Expired state grants nothing. */
  async start(): Promise<void> {
    this.persist();
    await this.options.changed();
    this.scheduleExpiry();
  }

  /** The grants in force, of a house (and of one of its pets). */
  active(house?: string, pet?: string): TemporaryGrant[] {
    return this.grants.filter((grant) => grant.expiresAt > this.clock.now() && (house === undefined || grant.house === house) && (pet === undefined || grant.pet === pet))
      .map((grant) => ({ ...grant, addresses: [...grant.addresses] }));
  }

  /** A house's grants in force, as the gateway holds them: each widens only its own pet's policy. */
  petGrants(house: string): PetGrant[] {
    return this.active(house).map((grant) => ({ pet: grant.pet, entry: grantEntry(grant) }));
  }

  /** What `pet` may reach: `base` (its house's) and its own grants. */
  effective(house: string, pet: string, base: NetworkPolicy): NetworkPolicy {
    const allow = [...base.allow];
    for (const grant of this.active(house, pet)) {
      if (!reaches({ kind: "allowlist", allow }, { host: grant.domain, port: grant.port }, this.clock.now())) allow.push(grantEntry(grant));
    }
    return { kind: "allowlist", allow };
  }

  list(house: string, pet: string): { allowed: AllowEntry[]; temporary: TemporaryGrant[] } {
    const policy = this.options.policy(house, pet);
    if (!policy) throw new HouseholdError(`unknown bot ${house}/${pet}`);
    return { allowed: this.effective(house, pet, policy).allow, temporary: this.active(house, pet) };
  }

  async request(house: string, pet: string, rawDomain: string, rawReason: string, rawPort: number = 443, signal?: AbortSignal): Promise<NetworkRequestResult> {
    const at = this.options.admit?.(house, pet);
    const bound = this.options.bind?.(house, pet) ?? (() => true);
    const domain = requestDomain(rawDomain);
    const port = requestPort(rawPort);
    const reason = requestReason(rawReason);
    if (this.stopped || signal?.aborted) return { domain, port, status: "cancelled" };
    const policy = this.options.policy(house, pet);
    if (!policy) return { domain, port, status: "unavailable" };
    // A wildcard covers a local name or address without reaching it: that is still to ask for.
    if (reaches(this.effective(house, pet, policy), { host: domain, port }, this.clock.now())) return { domain, port, status: "already-allowed" };
    const key = `${house}/${pet}/${domain}:${port}`;
    const existing = this.pending.get(key);
    if (existing) {
      if (existing.reason !== reason) return { domain, port, status: "busy" };
      const cancel = () => existing.controller.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      try { return await existing.result; } finally { signal?.removeEventListener("abort", cancel); }
    }
    if (this.pending.size >= 20 || [...this.pending.keys()].filter((name) => name.startsWith(`${house}/`)).length >= 3) return { domain, port, status: "busy" };
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    const result = this.decide(house, pet, domain, port, reason, controller, at, bound);
    this.pending.set(key, { house, pet, reason, controller, result });
    try { return await result; } finally {
      signal?.removeEventListener("abort", cancel);
      this.pending.delete(key);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelExpiry?.();
    for (const { controller } of this.pending.values()) controller.abort();
    await this.writes;
  }

  /**
   * The pets in the config now. One that left it takes its grants with it, and its pending requests are closed.
   * A disabled pet keeps both: its stopped VM reaches nothing, and a grant runs out on its own. Applying the
   * policy is the caller's (a reload applies it next).
   */
  /** `frozen`: the workspaces whose config drives no cleanup now (paused): nothing of theirs is dropped. */
  setPets(pets: { house: string; pet: string }[], frozen: ReadonlySet<string> = new Set()): void {
    this.drop((house, pet) => !frozen.has(house) && !pets.some((item) => item.house === house && item.pet === pet));
  }

  /**
   * A deleted bot's grants and pending requests go, whatever the config says now: a bot made again under its name
   * inherits none. Applying the policy is the caller's.
   */
  forget(house: string, pet: string): void { this.drop((h, p) => h === house && p === pet); }

  private drop(gone: (house: string, pet: string) => boolean): void {
    for (const { house, pet, controller } of this.pending.values()) if (gone(house, pet)) controller.abort();
    if (!this.grants.some(({ house, pet }) => gone(house, pet))) return;
    this.grants = this.grants.filter(({ house, pet }) => !gone(house, pet));
    this.persist();
    this.scheduleExpiry();
  }

  async revoke(house: string, pet: string, domain: string, rawPort: number = 443): Promise<void> {
    const port = requestPort(rawPort);
    if (this.stopped) throw new HouseholdError("Household is stopping");
    await this.write(async () => {
      this.grants = this.grants.filter((grant) => !sameGrant(grant, house, pet, domain, port));
      this.persist();
      await this.options.changed();
      this.scheduleExpiry();
    });
  }

  private async decide(house: string, pet: string, domain: string, port: number, reason: string, controller: AbortController, at?: Admission, bound: () => boolean = () => true): Promise<NetworkRequestResult> {
    let timeout = false;
    const cancelTimer = this.clock.after(this.options.waitMs ?? WAIT_MS, () => { timeout = true; controller.abort(); });
    try {
      const cancelled = new Promise<undefined>((resolve) => controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      // What the owner is shown is what a temporary grant reaches; a name leading to this machine or a reserved range is never asked about.
      const deferred=this.options.deferScreen?.(house,pet)??false;
      // A scout's owner approves a name unseen, so a scout never asks for the local network.
      if (deferred && offPublic({ host: domain, port })) return { domain, port, status: "refused", message: "A scout cannot ask for an address or a name on the local network. Its owner may add it to the scout's network themselves." };
      let screened = deferred ? {addresses:[] as string[]} : await Promise.race([this.options.screen(domain), cancelled]);
      if (screened === undefined || this.stopped) return { domain, port, status: timeout ? "timeout" : "cancelled" };
      const title = this.options.petTitle(house, pet);
      if ("failed" in screened) return { domain, port, status: "unresolvable", message: "The domain does not resolve to any address; nothing was asked of your owner. Check the name." };
      if ("private" in screened) {
        await this.options.notice(house, pet, `Denied ${title} access to ${shown(domain, port)}: it points to ${screened.private}, this machine or a reserved address, which chat never grants. If it is needed, add it to the workspace's allowlist yourself.`, at).catch(() => {});
        return { domain, port, status: "refused", message: "The domain resolves to this machine or a reserved address. Household never grants such a domain from chat; your owner was told and may add it to the workspace's allowlist themselves." };
      }
      let { addresses } = screened;
      // On the local network: said on the card. For good only as the address itself: a name may lead elsewhere later.
      const lan = "lan" in screened && screened.lan !== undefined;
      const literal = isLanLiteral(domain);
      // Who asks for what, why (its own words, quoted), and the addresses a grant would reach: what the owner approves.
      const text = cardText({
        title: `${html(title)} wants to reach ${html(shown(domain, port))}`,
        quote: { label: "Why", text: reason }, cut: false,
        facts: [...(deferred
          ? ["Resolves: checked only after you allow it", "For: this run of the scout only"]
          : [
            ...(literal ? [] : [`Resolves to: ${addresses.map((address) => `<code>${address}</code>`).join(", ")}`]),
            ...(lan ? [literal ? "A device on your local network" : "A device on your local network: to allow it for good, add its address to the allowlist"] : []),
          ]), ...this.options.facts?.(house, pet) ?? []],
      });
      // The wait runs on through the card's confirmation step: a timeout closes it wherever it is.
      const decided = await Promise.race([this.options.choose(house, pet, networkCard(text, `${domain}:${port}`, deferred || ((lan || offPublic({ host: domain, port })) && !literal), lan), controller.signal, at), cancelled]);
      if (controller.signal.aborted || this.stopped) return { domain, port, status: timeout ? "timeout" : "cancelled" };
      if (!this.options.policy(house, pet)) return { domain, port, status: "unavailable" };
      if (decided?.step !== "resolved") return { domain, port, status: "unavailable" };
      const { decision } = decided;
      if (decision === "denied") return { domain, port, status: "denied" };
      this.options.allowed?.(house, pet);
      if(deferred){
        const checked=await Promise.race([this.options.screen(domain),cancelled]);
        if(!checked||controller.signal.aborted)return {domain,port,status:"cancelled"};
        if("failed" in checked)return {domain,port,status:"unresolvable"};
        // A scout's owner approved a name unseen: it never leads into the local network.
        if("private" in checked||checked.lan!==undefined){await this.options.notice(house,pet,"Access refused: the approved domain resolves to a non-public address.",at);return {domain,port,status:"refused"};}
        addresses=checked.addresses;
      }
      return await this.write(async () => {
        if (controller.signal.aborted || this.stopped || !this.options.policy(house, pet)) return { domain, port, status: "cancelled" } as NetworkRequestResult;
        // Its workspace paused (as its config reads now): the decision is not taken, temporary or for good.
        if (await this.options.paused?.(house)) return { domain, port, status: "unavailable", message: PAUSED } as NetworkRequestResult;
        if (decision === "permanent") {
          await this.options.permanent(house, `${domain}:${port}`, pet, lan);
          // This is a durable owner decision. Never delete an entry another editor may now rely on.
          const pending: NetworkRequestResult = { domain, port, status: "permanent-pending", message: "Your owner approved this domain and TCP port and the permanent allowance was saved. It is not confirmed effective yet; Household must apply network policy successfully before you retry access." };
          if (this.stopped) return pending;
          let paused: ReadonlySet<string> | void;
          try { paused = await this.options.changed(); } catch {
            return pending;
          }
          // Paused as it was applied (by the config read for that publication): saved, not in force.
          if (paused?.has(house) || !this.options.policy(house, pet)) return pending;
          return { domain, port, status: "permanent" } as NetworkRequestResult;
        }
        const expiresAt = this.clock.now() + NETWORK_TTL_MS;
        const grant: TemporaryGrant = { house, pet, domain, port, addresses, reason, expiresAt };
        // Private to the publication that validates it (`changed`'s `staged`): it joins the grants in force, which every
        // other publication carries, only in that one's step, saved first, and taken back if it fails.
        let kept = false;
        const staged: StagedGrant = {
          house, pet, entry: grantEntry(grant),
          stillAsked: () => !controller.signal.aborted && !this.stopped && bound(),
          keep: () => {
            // What it replaces has run out (one in force would have made the request already allowed).
            const before = this.grants;
            this.grants = [...this.grants.filter((other) => !sameGrant(other, house, pet, domain, port)), grant];
            try { this.persist(); } catch (error) { this.grants = before; throw error; }
            kept = true;
          },
          drop: () => {
            if (!kept) return;
            kept = false;
            this.grants = this.grants.filter((other) => other !== grant);
            this.persist();
          },
        };
        const paused = await this.options.changed(staged);
        if (!kept) {
          if (!staged.stillAsked()) return { domain, port, status: "cancelled" } as NetworkRequestResult;
          // Paused as its publication read the config (which withheld it): never in force.
          return { domain, port, status: "unavailable", message: PAUSED } as NetworkRequestResult;
        }
        if (paused?.has(house) || !this.options.policy(house, pet)) return { domain, port, status: "unavailable", message: PAUSED } as NetworkRequestResult;
        this.scheduleExpiry();
        return { domain, port, status: "temporary", expiresAt } as NetworkRequestResult;
      });
    } catch { return { domain, port, status: "failed" }; } finally { cancelTimer(); }
  }

  private write<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writes.then(operation);
    this.writes = next.catch(() => {});
    return next;
  }

  private persist(): void { this.options.store.set(STATE_KEY, JSON.stringify(this.grants)); }

  private scheduleExpiry(): void {
    this.cancelExpiry?.();
    if (this.stopped || this.grants.length === 0) return;
    const at = Math.min(...this.grants.map((grant) => grant.expiresAt));
    this.cancelExpiry = this.clock.after(Math.max(0, at - this.clock.now()), () => void this.expire());
  }

  private async expire(): Promise<void> {
    await this.write(async () => {
      if (this.stopped) return;
      this.grants = this.active();
      try {
        this.persist();
        await this.options.changed();
      } catch {
        // Retry even after the last grant expired; effective() already excludes expired grants.
        if (!this.stopped) this.cancelExpiry = this.clock.after(1000, () => void this.expire());
        return;
      }
      this.scheduleExpiry();
    });
  }
}
