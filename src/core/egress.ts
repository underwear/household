import { covers, entryReach, formatEndpoint, isIpLiteral, pinnedReach, reachOf, sameEndpoint, within, type AllowEntry, type Endpoint, type NetworkPolicy, type Reach } from "./network-policy";
import { isLocalName, isPublicAddress } from "./private-address";
import type { AgentRole } from "./agent-profile";

/**
 * Whose rule the gateway judges a caller by: a house's (its bots and sideworkers follow their workspace's policy), or
 * one agent's own (`AgentProfile.network: "own"`): a scout run's, or a throwaway VM's of Household's own (`utility`: a
 * Claude sign-in's, no house and no bot, under the name Household keeps for them). The role keeps the two apart.
 */
export type Subject = { kind: "house"; name: string } | AgentSubject;
export type AgentSubject = { kind: "agent"; house: string; pet: string; role: AgentRole };

/** Who is calling: a pet of a house. */
export interface PetIdentity {
  house: string;
  pet: string;
}

/** Pet-visible capability, used only between a pet and Household's gateway. */
export const PET_TOKEN_HEADER = "x-household-token";
/**
 * A pet as its token names it: who, the placement the token was issued for (the app's role and parent of the agent,
 * opaque here) if it was issued for one, and which issue of its token it showed (`generation`: the token's published
 * digest, never the token). The relay passes placement and generation on; the agent API's authorization compares them
 * with the agent placed under that name now and the token published for it now, when it dispatches the request.
 */
export interface TokenHolder extends PetIdentity { placement?: string; generation?: string }

/**
 * The placement of a token issued while its name was wanted under two placements at once: no agent has it, so the
 * token is issued anew once the name has one placement again.
 */
export const AMBIGUOUS_PLACEMENT = "ambiguous";
/** Policy stores only a digest; the persistent registry owns the raw capability. */
export interface PetTokenIdentity extends PetIdentity { placement?: string; sha256: string }

/** What a caller of the gateway shows: where it comes from, and its request's headers (lower-case names). */
export interface Caller {
  source: string;
  header: (name: string) => string | undefined;
}

/**
 * The one identity seam: which pet a caller is (today by source address; R1 by a House token in a header), or
 * undefined for none. The proxy asks it once per CONNECT, the relay once per request; nothing else looks.
 */
export type Identify = (caller: Caller) => TokenHolder | undefined;

/**
 * On requests to `target`, the gateway removes every header of `strip` (all the host's credential headers, the
 * agent says which) and sets `header` to `prefix` + the secret named `secret` (the pet's key). A request with none
 * of them is refused: a placeholder is never sent on. The pet holds only a placeholder; the value never leaves the gateway.
 */
export interface CredentialRule {
  target: Endpoint;
  /** Lower case. */
  header: string;
  prefix: string;
  secret: string;
  /** Lower case; holds `header`. */
  strip: string[];
  /**
   * An owner's secret: only where `header` holds this placeholder (as is, or in `Basic` credentials) is it
   * replaced by the value; nothing is stripped, and a request without it passes as it is. None: an agent's key.
   */
  match?: string;
  /**
   * An agent's key a credential source keeps (a sign-in): its token comes and goes as the source renews it. Without one
   * now, a request is answered 503 with when to try again (it may be back in a moment), never sent; any other key
   * missing is a 403.
   */
  managed?: true;
  /**
   * An owner's secret a credential source keeps: the binding its value was resolved for (its workspace, account and
   * secret as they are now; G1 v4.1). Its keeper is asked with it, and a rule of another binding (a request held across
   * a change) gets nothing. Only on such a rule: no other's bytes change.
   */
  binding?: string;
}

export interface SubjectRule {
  subject: Subject;
  /** What every pet of the subject may reach. */
  policy: NetworkPolicy;
  /** What single pets may reach besides: the grants their owner approved for them from chat. */
  grants?: PetGrant[];
  /** Hosts whose requests the gateway opens up, to fill in the calling pet's key. */
  intercept: Endpoint[];
}

/** An allowlist entry one pet holds (a grant from chat): it widens that pet's policy, never its housemates'. */
export interface PetGrant {
  pet: string;
  entry: AllowEntry;
}

export type Decision =
  /**
   * `intercept`: the connection must be opened up, to fill in the calling pet's key. `reach`: where the proxy may
   * connect (`Reach`): by name only for `any`; else to an address it resolved and checked, never to another.
   */
  | { verdict: "allow"; subject: Subject; intercept: boolean; reach: Reach }
  | { verdict: "deny"; subject?: Subject; reason: string };

/** How the log names an agent subject, by its role: a utility as Household's own, as it always has. */
const AGENT_SUBJECT_WORD: { readonly [R in AgentRole]: string } = { bot: "bot", sideworker: "sideworker", scout: "scout", utility: "household" };

/**
 * A subject as the log and the gateway's refusals name it: `workspace 'work'`, `scout 'work'`; Household's own sign-in VMs
 * as what they are (`a sign-in VM`), never as a workspace the owner never made.
 */
export function describeSubject(subject: Subject): string {
  if (subject.kind === "agent" && subject.role === "utility") return "a sign-in VM";
  return subject.kind === "house" ? `workspace '${subject.name}'` : `${AGENT_SUBJECT_WORD[subject.role]} '${subject.house}'`;
}

/** The house a subject's callers come from (a utility's: the name Household keeps for its own VMs). */
export function subjectHouse(subject: Subject): string {
  return subject.kind === "house" ? subject.name : subject.house;
}

/** The rule of the calling agent: its own, when it has one (a scout run, a utility); else its house's. */
export function ruleOf(rules: SubjectRule[], pet: PetIdentity): SubjectRule | undefined {
  return rules.find(({ subject }) => subject.kind === "agent" && subject.house === pet.house && subject.pet === pet.pet)
    ?? rules.find(({ subject }) => subject.kind === "house" && subject.name === pet.house);
}

/** What `pet` of the rule's subject may reach: the subject's policy and the pet's own grants. */
export function petPolicy(rule: SubjectRule, pet: string): NetworkPolicy {
  const own = (rule.grants ?? []).filter((grant) => grant.pet === pet).map(({ entry }) => entry);
  return { kind: "allowlist", allow: [...rule.policy.allow, ...own] };
}

/**
 * The whole egress policy, independent of how the target was learned (CONNECT now, SNI later) and of how the
 * caller was told (`Identify`): the calling pet's policy (its house's and its own grants) judges the target.
 */
export function decide(rules: SubjectRule[], pet: PetIdentity, target: Endpoint, now = Date.now()): Decision {
  const rule = ruleOf(rules, pet);
  if (!rule) return { verdict: "deny", reason: "the caller's workspace has no network policy" };
  const { subject, intercept } = rule;
  const policy = petPolicy(rule, pet.pet);
  const allowed = reachOf(policy, target, now);
  if (!allowed) {
    const reason = `host ${formatEndpoint(target)} is not allowed by Household for ${describeSubject(subject)}`;
    return { verdict: "deny", subject, reason };
  }
  // A host to intercept is one an agent declares or an owner's secret names: exact, whatever else covers it; the
  // interception does not widen the allowlist entry's address reach.
  const intercepted = intercept.some((host) => sameEndpoint(host, target));
  let reach = allowed;
  // A wildcard never reaches a local name or a private address. A grant pinned to addresses the owner approved may:
  // the proxy connects to those only.
  if (reach === "public" && offPublic(target)) {
    const pinned = pinnedReach(policy, target, now);
    if (!pinned) return { verdict: "deny", subject, reason: privateReason(target, subject) };
    reach = pinned;
  }
  return { verdict: "allow", subject, intercept: intercepted, reach };
}

/** Whether a target says by itself that it is not on the public internet: a local name, or a non-public address. */
export function offPublic(target: Endpoint): boolean {
  return isLocalName(target.host) || (isIpLiteral(target.host) && !isPublicAddress(target.host));
}

/** Whether `policy` lets a connection reach `target`: an entry covers it, and not a wildcard alone where it is not public. */
export function reaches(policy: NetworkPolicy, target: Endpoint, now = Date.now()): boolean {
  const reach = reachOf(policy, target, now);
  return reach !== undefined && (reach !== "public" || !offPublic(target) || pinnedReach(policy, target, now) !== undefined);
}

/**
 * Until when a tunnel `pet` opened to `target`, as far as `opened` (by name, or to one checked address), may stay
 * open (Infinity: no deadline); undefined: not now. Only entries that allow it as far as it went count: a wildcard
 * never keeps a tunnel opened by name open, nor does a grant pinned to other addresses.
 */
export function openUntil(rules: SubjectRule[], pet: PetIdentity, target: Endpoint, opened: Reach, now = Date.now()): number | undefined {
  const decision = decide(rules, pet, target, now);
  if (decision.verdict === "deny" || !within(opened, decision.reach)) return undefined;
  const deadlines = petPolicy(ruleOf(rules, pet)!, pet.pet).allow
    .filter((entry) => covers(entry, target, now) && within(opened, entryReach(entry)))
    .map(({ expiresAt }) => expiresAt ?? Infinity);
  return deadlines.length > 0 ? Math.max(...deadlines) : undefined;
}

/** Why a host that may reach public addresses only is refused: it is (or resolves to `address`) not on the public internet. */
export function privateReason(target: Endpoint, subject: Subject, address?: string): string {
  const what = address ? `host ${formatEndpoint(target)} resolves to ${address}, which is` : `host ${formatEndpoint(target)} is`;
  return `${what} not on the public internet: only an exact entry the owner wrote reaches a private address; list it so in the allowlist of ${describeSubject(subject)}`;
}
