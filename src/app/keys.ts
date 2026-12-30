import type { House, Household } from "../core/household";
import type { Secret } from "../core/secrets";
import type { AgentKey } from "../core/keys";
import { namesSource, withheldWords, type CredentialSource, type SigninInfo } from "../core/credential-source";
import type { Allowance } from "../core/allowance";
import { sameEndpoint } from "../core/network-policy";
import type { PetKeys } from "./gateway";
import type { KeyView, SecretView, SigninView } from "./web-views";
import { formatHosts, hiddenFromBots, isSourceManaged, secretPlaceholder } from "../core/secrets";
import { secretBinding } from "./scout-secret-access";
import { legacyKeyUsers, oldScoutTies } from "../core/scouts";
import type { SourcedSecrets } from "./source-values";
import { sourceMarker, type SecretSourceView } from "../core/secret-sources";
import { shownName } from "../core/names";
import { keyKind, knownCredentialSources, takenProviders, type HarnessMap, type PlacedPet } from "./agents";
import { keyUse, sourceUseOf } from "../core/agent";
import { keySecret, ownSecret, unfilledSecret } from "./gateway";
import type { CredentialRule } from "../core/egress";
import { legacyGeneratedNote, namesFacts, type SigninFacts } from "../core/signin-facts";
import { describeCredential, keyCredentialKind, keyScope, secretScope, type CredentialTimesView } from "./credentials";

/** What the admin says of a key whose provider no harness of this Household takes. */
const UNKNOWN_PROVIDER_KEY = "No harness of this Household takes this key's provider (one removed, or the config is from a newer Household): it is kept as written, and no bot runs on it.";

/** When each key or secret (by its scope, `credentials.ts`) was added and last replaced; none: Household keeps no times here. */
export type CredentialTimesOf = (scope: string) => CredentialTimesView;
const noTimes: CredentialTimesOf = () => ({ createdAt: null, updatedAt: null });

/**
 * What the gateway needs to fill in the pets' keys: each pet's rules (its key's wire, naming the key's file, and
 * every credential header its agent sends to that host, to strip) and the values of the keys some pet runs on (no
 * other key goes to the gateway). An owner's secret whose value a credential source keeps (its config value a marker)
 * gets that source's value staged now (`sourced`), never the marker: with none yet its file is absent, and its rules
 * (`managed`) are built all the same, so the gateway holds or refuses its placeholder. On a host of the secret's its
 * source gives no values for, its rule names a file that is never written (`unfilledSecret`): refused there.
 */
export function petKeys(placed: PlacedPet[], keys: AgentKey[], resolved: ReadonlyMap<string, string> = new Map(), houses: readonly Pick<House, "name" | "secrets">[] = [], sourced?: SourcedSecrets): PetKeys {
  const secrets: Record<string, string> = {};
  const pets = placed.map(({ house, pet, agent, key, keyUse, secrets: placedSecrets = [] }) => {
    let value = keys.find((each) => each.name === key)?.value;
    // A marker of a source the bot's harness accepts is never a credential: its account's current token, which Household keeps, goes in its place.
    const marker = value === undefined ? undefined : sourceUseOf(agent, value);
    if (marker?.withoutToken === "empty") {
      // A sign-in between tokens (renewing, or ended) still places its bots: the gateway answers them 503 until it has one.
      value = resolved.get(key) ?? "";
    } else if (marker) {
      // Never placed so (`readiness` holds its bots back); were one given, it gets no credential: never the marker.
      value = resolved.get(key) || undefined;
    }
    if (value !== undefined) secrets[keySecret(key)] = value;
    const credentials: CredentialRule[] = (marker && value === undefined ? [] : keyUse.wire).map((wire) => {
      const strip = agent.credentialHeaders.filter(({ target }) => sameEndpoint(target, wire.target)).flatMap(({ headers }) => headers);
      return { ...wire, secret: keySecret(key), strip: [...new Set([wire.header, ...strip])], ...(marker ? { managed: true as const } : {}) };
    });
    for (const { name, hosts, header, placeholder, binding } of placedSecrets) {
      const found = houses.find(each => each.name === house)?.secrets?.find(each => each.name === name);
      const value = found?.value;
      if (value === undefined) continue; // a secret gone since it was placed: its placeholder stays one
      // A scout run's is looked up by name, so it counts only while it is still the secret the owner approved (amendment
      // 4): rebound since (its hosts, header, variable or source changed, or made again otherwise), its placeholder stays one.
      if (binding !== undefined && secretBinding(found!) !== binding) continue;
      if (isSourceManaged(value)) {
        const found = sourced?.of(house, name);
        if (found?.value !== undefined) secrets[ownSecret(house, name)] = found.value;
        for (const target of hosts) {
          // A host the secret names that its source gives no values for: a file never written, said ended, so the gateway
          // refuses its placeholder there (never the source's value, never the placeholder sent on).
          const filled = !found || found.hosts.some((each) => sameEndpoint(each, target));
          credentials.push({ target, header, prefix: "", secret: filled ? ownSecret(house, name) : unfilledSecret(house, name), strip: [], match: placeholder, managed: true, ...(found?.binding === undefined ? {} : { binding: found.binding }) });
        }
        continue;
      }
      secrets[ownSecret(house, name)] = value;
      for (const target of hosts) credentials.push({ target, header, prefix: "", secret: ownSecret(house, name), strip: [], match: placeholder });
    }
    return { house, pet, credentials };
  });
  return { pets, secrets };
}

/** A sign-in as the key list shows it: whose (what the provider says of it) and until when. */
export type KeySignin = SigninInfo;

/** The keys as the web UI and the API show them, with the pets that name each: never a value, only its description. */
export function keyViews(agents: HarnessMap, household: Household, allowances?: (key: string) => Allowance | undefined, signins?: (key: Pick<AgentKey, "name" | "provider" | "value">) => KeySignin | undefined, times: CredentialTimesOf = noTimes, sources: readonly CredentialSource[] = knownCredentialSources(), stores: readonly SigninFacts[] = []): KeyView[] {
  const users = new Map<string, string[]>();
  for (const house of household.houses) {
    for (const pet of house.pets) if (pet.key !== undefined) users.set(pet.key, [...(users.get(pet.key) ?? []), `${house.name}/${pet.name}`]);
  }
  // A provider some installed harness takes, on or off; a sign-in found in the sources' table by its marker, whatever
  // harness runs (p6-design.md A.2.5): with its harness off, a sign-in key still shows its source and details.
  const taken = new Set(takenProviders(agents));
  const sourceOf = (key: AgentKey) => sources.find((source) => namesSource(source, key));
  // A plugin key source's, by its shipped facts (p68-design.md §2.1): an older release's generated note shows as its
  // fixed note (M4), an owner's as written.
  const storeOf = (key: AgentKey) => stores.find((facts) => namesFacts(facts, key));
  const noteOf = (key: AgentKey) => { const facts = storeOf(key); return facts && legacyGeneratedNote(facts, key.note) ? facts.note : key.note; };
  return household.keys.map((key) => ({
    name: key.name,
    // A provider no harness takes: kept as written, its key of no use, and nothing of its value described.
    provider: taken.has(key.provider) ? key.provider : shownName(key.provider, "provider"),
    kind: keyKind(agents, key, sources) ?? null,
    credential: describeCredential(key.value, taken.has(key.provider) ? keyCredentialKind(key.value) : "opaque"),
    ...times(keyScope(key.name)),
    note: noteOf(key) ?? null,
    pets: users.get(key.name) ?? [],
    houses: key.houses ?? null,
    allowOverage: key.allowOverage === true,
    allowance: allowances?.(key.name) ?? null,
    accountConnectors: keyUseOf(agents, key)?.accountConnectors === true,
    signin: signinView(sourceOf(key) || storeOf(key) ? signins?.(key) : undefined, `house key signin ${sourceOf(key)?.id ?? storeOf(key)?.id ?? ""} ${key.name}`),
    source: sourceOf(key)?.id ?? storeOf(key)?.id ?? null,
    ...(taken.has(key.provider) ? {} : { problem: UNKNOWN_PROVIDER_KEY }),
  }));
}

function signinView(info: KeySignin | undefined, again: string): SigninView | null {
  if (!info) return null;
  return {
    email: info.email ?? null, orgName: info.orgName ?? null, subscriptionType: info.subscriptionType ?? null, expiresAt: info.expiresAt, endsAt: info.endsAt ?? null, renewedAt: info.renewedAt ?? null,
    withheld: info.withheld ?? null,
    problem: info.withheld ? withheldWords(info.withheld, `${again}, or Sign in again in the admin`) : info.unavailable ? `no plugin keeps it now (${info.unavailable}): it gets no new token until one does` : null,
  };
}

/** How the first agent of its provider that takes it runs on `key`. */
function keyUseOf(agents: HarnessMap, key: AgentKey) {
  for (const agent of agents.values()) {
    if (!agent.providers.includes(key.provider)) continue;
    const use = keyUse(agent, key.provider, key.value);
    if (!("problem" in use)) return use;
  }
  return undefined;
}

/** The owner's secrets as the web UI and the API show them: never a value, only its description. */
export function secretViews(house: House, times: CredentialTimesOf = noTimes, sourced?: (value: string) => SecretSourceView | undefined, scouts?: (secret: Secret) => boolean | undefined): SecretView[] {
  return (house.secrets ?? []).map((secret) => ({
    name: secret.name,
    // A credential source's: where it comes from, and whether it gets a value now; its marker is no credential to describe.
    ...(isSourceManaged(secret.value) ? { source: sourced?.(secret.value) ?? unreadSource(secret.value) } : {}),
    credential: isSourceManaged(secret.value) ? { last4: null, length: null, fingerprint: null } : describeCredential(secret.value, "opaque"), // may be a password, or go inside Basic credentials
    ...times(secretScope(house.name, secret.name)),
    hosts: formatHosts(secret.hosts),
    header: secret.header,
    env: secret.env,
    placeholder: secretPlaceholder(secret.name),
    // The two switches, each its own (amendment 5): hidden from bots (the legacy field present), and "Scouts may use"
    // (the owner's record, bound to the secret as it is: app/scout-secret-access.ts). A credential source's never.
    hiddenFromBots: hiddenFromBots(secret),
    // Its record unreadable now (`scouts` answers undefined): unavailable, never said on.
    scouts: isSourceManaged(secret.value) ? "unavailable" : ((allowed) => (allowed === undefined && scouts ? "unavailable" : allowed ? "on" : "off"))(scouts?.(secret)),
    // What warns before a show or a delete (an old capability key names it) apart from what warns before a new variable
    // (any old capability it is tied to, its own list's included): each says only what v0.28 would pause over.
    ...(legacyKeyUsers(house.legacyScouts, secret.name).length ? { oldScouts: legacyKeyUsers(house.legacyScouts, secret.name) } : {}),
    ...(oldScoutTies(house.legacyScouts, secret).length ? { oldScoutTies: oldScoutTies(house.legacyScouts, secret) } : {}),
    note: secret.note ?? null,
  }));
}

/** Where a secret from a credential source gets its value, when no daemon runs the sources: its marker read alone. */
function unreadSource(value: string): SecretSourceView {
  const marker = sourceMarker(value);
  return marker ? { source: marker.source, label: marker.source, account: marker.account, unavailable: "not available: Household isn't running its credential sources" } : { source: "", label: "a credential source", account: "", unavailable: "its value names a credential source in a form Household can't read (household-source:<source>:<account>)" };
}
