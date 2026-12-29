import { z } from "zod";
import { fitsKeyShape, type AgentModel, type CallRecord, type KeyKindSpec, type ScreenChoice, type ScreenDialog, type SendResult, type SourceUse, type Wire } from "./agent";
import type { AgentEvent } from "./agent-events";
import type { Allowance } from "./allowance";
import { DIALOG_LIMITS, type DialogQuestion } from "./dialog";
import { HouseholdError } from "./errors";
import { coreVariable, credentialOrEndpointName, envSnapshot, HARNESS_ENV_NAME } from "./harness-env";
import type { Endpoint } from "./network-policy";
import { parseOutboundEntry } from "./outbound";
import type { DescribedHarness, HarnessWire } from "./plugin";
import type { ManifestHarness } from "./plugin-manifest";
import { hostLike, keyHelp, plainWordsProblem, providerSetups } from "./setup-text";

/*
 * The harness contract's checks (p6-design.md §2.2–§2.4): what a plugin's `describe` gives of a harness, against its
 * manifest's `provides.harnesses` entry, before anything reads it; and what its driver gives back at run time, every
 * answer of which came through the bot's VM (untrusted), shaped before core uses it. Pure.
 */

/**
 * The account a source use's `env` is asked with at describe, to see its placeholders' names and shapes. It holds no
 * `household`, so a use whose only placeholder is the account is refused there (it would hold none for a real account).
 */
export const PROBE_ACCOUNT = "probe-acct-7f3c";

const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max && !UNPRINTABLE.test(value);
const isOptionalText = (value: unknown, max: number) => value === undefined || isText(value, max);
const isFn = (value: unknown) => typeof value === "function";
const isOptionalFn = (value: unknown) => value === undefined || isFn(value);
const isList = (value: unknown, max: number): value is unknown[] => Array.isArray(value) && value.length <= max;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** An id of an option, a mode, a model's setting value (p6-design.md §2.5). */
const OPTION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SETTING_KEY = /^[a-z][a-zA-Z0-9]{0,39}$/;
/** A model's id: printable, no space, at most 128. */
const MODEL_ID = /^[A-Za-z0-9][\x21-\x7e]{0,127}$/;
/** A path inside the guest from its root (`/home/agent`): never climbing out. */
export const absolutePath = (value: unknown): value is string => typeof value === "string" && value.length <= 200 && /^\/[A-Za-z0-9._@/-]*$/.test(value) && !value.split("/").slice(1).some((part) => part === ".." || part === ".");
/** The headers that carry a key, the only ones a harness may name as its credential headers (the gateway swaps nothing else). */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(["authorization", "x-api-key"]);

/** A wire target as core keeps it: canonical, `host` or `host:port`; undefined when it is no exact host. */
function targetOf(text: unknown): Endpoint | undefined {
  if (typeof text !== "string") return undefined;
  const entry = parseOutboundEntry(text, { wildcards: false });
  return "refused" in entry ? undefined : { host: entry.host, port: entry.port };
}
const formatTarget = (target: Endpoint) => (target.port === 443 ? target.host : `${target.host}:${target.port}`);

/** Where a key variable's name must start besides a harness's own `reservedEnv` prefixes: Household's, which no secret takes. */
const HOUSEHOLD_PREFIX = "HOUSEHOLD_";
/** A fixed literal of a key's env: short printable ASCII. */
const LITERAL = /^[\x20-\x7e]{1,256}$/;
/** A run that reads as a token or an encoded secret: a fixed literal holds none. */
const TOKEN_RUN = /[A-Za-z0-9_+/=-]{24,}/;
/**
 * Names that say where requests go (`…_BASE_URL`, `…_ENDPOINT`, `…_URL`, `…_HOST`, `…_BASE`): no key env sets one, as a
 * placeholder or a literal. A value merely holding `household` is a placeholder to these checks, so only the name can
 * keep a key's env from pointing its bot elsewhere.
 */
const ENDPOINT_NAME = /(?:^|_)(?:BASE_?URL|API_BASE|API_URL|ENDPOINT|URLS?|URI|HOSTS?|HOSTNAME|BASE|ADDR|ADDRESS|SERVER|ORIGIN|DOMAIN)$/i;
/** An address (`scheme://`): no key-env value holds one, placeholder or literal. */
const SCHEME = "://";
/** An IP literal or `localhost` (with or without a port): where requests could go, which a fixed literal never names. */
const LOCAL_OR_IP = /(?:^|[^0-9.])\d{1,3}(?:\.\d{1,3}){3}(?![0-9.])|\[[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*\]|\blocalhost\b/i;

/**
 * What a key's env is checked against beyond its names' syntax (p6-design.md A.1): where its names may start, and what
 * a fixed literal may not look like.
 */
export interface KeyEnvRules {
  /** The harness's own `reservedEnv` prefixes (its manifest's): every key-env name starts with one, or with `HOUSEHOLD_`. */
  prefixes: readonly string[];
  /** The shapes of every installed harness's key kinds (its own included): a literal fits none. */
  kinds: readonly KeyKindSpec["match"][];
  /** The marker prefixes of the credential sources Household has: a literal starts with none. */
  markers: readonly string[];
}

/** A key's env value is a placeholder: it holds `household` (any case), or, for a source use, the account. */
const isPlaceholder = (value: string, account?: string) => /household/i.test(value) || (account !== undefined && value.includes(account));

/**
 * Why `env` (a key kind's, or a source use's for `account`) is not a key's env, or undefined; `literals` gets its fixed
 * literals, by name. Each value is a placeholder, or a fixed literal: under a name that reads as no key, token or
 * endpoint, short printable ASCII, and looking like no key (no installed kind's shape, no marker, no token-like run).
 * Every name starts with one of the harness's own prefixes or `HOUSEHOLD_`; at least one value holds `household` (else
 * the key goes nowhere). Values are plugin text, never the owner's: no check here can misfire on what an owner typed.
 */
export function keyEnvProblem(env: unknown, rules: KeyEnvRules, account?: string, literals?: Map<string, string>): string | undefined {
  if (!isRecord(env)) return "its env is not a map of variables";
  const entries = Object.entries(env);
  if (entries.length === 0 || entries.length > 8) return "its env names 1 to 8 variables";
  for (const [name, value] of entries) {
    if (!HARNESS_ENV_NAME.test(name)) return "its env names a variable whose name is none";
    if (coreVariable(name)) return `its env names ${name}, which Household sets itself (or which steers its bots' traffic)`;
    // Key env is merged after a workspace's secrets: a name a secret could take would quietly replace its placeholder.
    if (!name.startsWith(HOUSEHOLD_PREFIX) && !rules.prefixes.some((prefix) => name.startsWith(prefix))) return `its env names ${name}, which starts with none of its manifest's reservedEnv prefixes${rules.prefixes.length ? ` (${rules.prefixes.join(", ")})` : ""} nor ${HOUSEHOLD_PREFIX}: a workspace secret could take that name`;
    if (ENDPOINT_NAME.test(name)) return `its env names ${name}, which says where requests go: a key's env never does, placeholder or not`;
    if (typeof value !== "string" || value.length === 0 || value.length > 4096 || UNPRINTABLE.test(value)) return `its env's ${name} is not printable text of at most 4096 characters`;
    if (value.includes(SCHEME)) return `its env's ${name} holds an address (://), which no key's env holds, placeholder or not`;
    if (isPlaceholder(value, account)) continue;
    // A fixed literal, then: it says which kind of key the placeholder beside it stands for.
    if (credentialOrEndpointName(name)) return `its env's ${name} reads as a key, a token or where requests go, so it holds a placeholder (the word household): a key's value never goes into a bot`;
    if (!LITERAL.test(value)) return `its env's ${name} is a fixed literal, so short printable ASCII (at most 256 characters)`;
    if (rules.kinds.some((kind) => fitsKeyShape(kind, value)) || rules.markers.some((prefix) => value.startsWith(prefix)) || TOKEN_RUN.test(value)) return `its env's ${name} looks like a key or a token, which a fixed literal may not`;
    if (hostLike(value) || LOCAL_OR_IP.test(value)) return `its env's ${name} names an address or a host, which a fixed literal may not`;
    literals?.set(name, value);
  }
  if (!entries.some(([, value]) => typeof value === "string" && /household/i.test(value))) return "its env holds no placeholder (a value with the word household), so the key would go nowhere";
  return undefined;
}

/** Why `wire` (a key kind's, source use's or connector's) is not one, every target in the manifest's `wire`; or undefined. */
/**
 * `wire`'s problem: each place one of `hosts`. `connector`: the hosts its manifest keeps for the account's connectors,
 * which only a source use's `connectorWire` goes to (`hosts` is then exactly them).
 */
function wireProblem(wire: unknown, hosts: ReadonlySet<string>, optional = false, connector: { hosts: ReadonlySet<string>; only: boolean } = { hosts: new Set(), only: false }): string | undefined {
  if (wire === undefined && optional) return undefined;
  if (!isList(wire, 8) || (!optional && wire.length === 0)) return "its wire names 1 to 8 places";
  for (const each of wire) {
    if (!isRecord(each)) return "a place of its wire is not one";
    const target = targetOf(each.target);
    const host = target ? formatTarget(target) : undefined;
    if (host !== undefined && !connector.only && connector.hosts.has(host)) return `its wire goes to ${host}, which its manifest keeps for the account's connectors (provides.harnesses[].accountConnectors.hosts): only a source use's connectorWire goes there`;
    if (host === undefined || !hosts.has(host)) return connector.only ? `its connectorWire goes to ${JSON.stringify(String(each.target).slice(0, 80))}, which is not among its manifest's account connectors' hosts (provides.harnesses[].accountConnectors.hosts)` : `its wire goes to ${JSON.stringify(String(each.target).slice(0, 80))}, which is not among its manifest's hosts (provides.harnesses[].wire)`;
    if (each.header !== "authorization" && each.header !== "x-api-key") return "its wire's header is authorization or x-api-key";
    if (typeof each.prefix !== "string" || each.prefix.length > 40 || UNPRINTABLE.test(each.prefix)) return "its wire's prefix is printable text of at most 40 characters";
  }
  return undefined;
}

/**
 * A harness's fixed literals (its key kinds' and its source uses' at the probe) and its placeholder suffix, as its
 * describe check found them: kept, so whether they look like another plugin's key kind can be asked again once every
 * plugin has described, with no plugin code run twice.
 */
export interface HarnessLiterals { harness: string; literals: readonly (readonly [string, string])[]; suffix?: string }

/** Why one of `facts`' literals or its suffix fits a key kind of `kinds` (other plugins'), or undefined. Pure. */
export function literalsProblem(facts: HarnessLiterals, kinds: readonly KeyKindSpec["match"][]): string | undefined {
  for (const [name, value] of facts.literals) if (kinds.some((kind) => fitsKeyShape(kind, value))) return `its harness ${facts.harness}: its env's ${name} looks like a key or a token, which a fixed literal may not`;
  const suffix = facts.suffix;
  if (suffix !== undefined && kinds.some((kind) => fitsKeyShape(kind, suffix))) return `its harness ${facts.harness}: its manifest's placeholders.suffix looks like a key or a sign-in's reference, so it could refuse a real one`;
  return undefined;
}

/**
 * What a harness's key env declares, as its check found it: every placeholder's and literal's name (which its driver's
 * `env` may never set), and each source use's fixed literals by source id (what it must give for every real account).
 */
export interface DeclaredKeyEnv {
  names: Set<string>;
  literals: Map<string, ReadonlyMap<string, string>>;
}
export const declaredKeyEnv = (): DeclaredKeyEnv => ({ names: new Set(), literals: new Map() });

/** What else a harness's key env is judged by: the other installed harnesses' key shapes, the sources' marker prefixes. */
export interface KnownKeys {
  kinds: readonly KeyKindSpec["match"][];
  markers: readonly string[];
}

/**
 * Why `value` (what `describe` gave for harness `manifest.name`, wrapped) does not hold, said with where; undefined
 * when it does. `sources`: the credential sources Household has, by id (a source use names one), each with the harness
 * its sign-ins reach (`CredentialSource.harness`: only that harness may use it, until a key-target source declares the hosts its tokens may go to, P6.8). `declared` gets what
 * its key env declares; `known`: the other installed harnesses' key shapes and the sources' markers, which its fixed
 * literals may not look like. Its functions run here as the plugin's code (a source use's `env` with the probe
 * account): a throw is the caller's to catch.
 */
/**
 * Where a credential source's sign-ins may reach: its one harness (a built-in source's), or a key source's shipped facts'
 * harnesses and the hosts its tokens may go to (p68-design.md §2.1, M8).
 */
export type SourceReach = string | { readonly harnesses: readonly string[]; readonly hosts: readonly string[] };

export function describedHarnessProblem(value: unknown, manifest: ManifestHarness, sources: ReadonlyMap<string, SourceReach>, declared: DeclaredKeyEnv = declaredKeyEnv(), known: KnownKeys = { kinds: [], markers: [] }): string | undefined {
  const where = `its harness ${manifest.name}`;
  const say = (what: string) => `${where}: ${what}`;
  if (!isRecord(value)) return say("is not described");
  const harness = value as unknown as DescribedHarness;
  const hosts = new Set(manifest.wire);
  // The hosts only the account's connectors reach, and the setting that turns them on: its manifest's (what an override
  // must keep as the plugin it replaces has it), never what its describe says.
  const connectorHosts = new Set(manifest.accountConnectors?.hosts ?? []);
  const plain = { hosts: connectorHosts, only: false }, connectorOnly = { hosts: connectorHosts, only: true };
  if (!isText(harness.label, 60)) return say("its label is printable text of at most 60 characters");
  // Its label and its kinds' names go into a key's problem (`keyProblemOf`), which can reach a chat as text.
  const labelWords = plainWordsProblem(harness.label, { code: false });
  if (labelWords) return say(`its label ${labelWords}`);
  if (!isOptionalText(harness.description, 400)) return say("its description is printable text of at most 400 characters");
  if (!absolutePath(harness.home)) return say("its home is an absolute path in the guest, without ..");
  // Its files moved to its manifest (p6-design.md A.2.1): what core reads of them with the plugin off.
  if (Object.hasOwn(harness, "files")) return say("its files are declared in the manifest now (provides.harnesses[].files)");
  for (const key of ["attach", "terminalSnapshot"] as const) if (harness[key] !== undefined && (!isList(harness[key], 16) || harness[key].length === 0 || !harness[key].every((part) => typeof part === "string" && part.length <= 200 && !/\0/.test(part)))) return say(`its ${key} is a fixed command of at most 16 parts`);
  if (!isList(harness.models, 200) || !harness.models.every((model) => typeof model === "string" && MODEL_ID.test(model))) return say("its models are at most 200 ids (printable, no space)");
  if (typeof harness.defaultModel !== "string" || !MODEL_ID.test(harness.defaultModel)) return say("its defaultModel is a model's id");
  for (const key of ["acceptsModel", "modelOptions", "acceptsReasoningEffort", "sameSubmission"] as const) if (!isOptionalFn(harness[key])) return say(`its ${key} is a function`);
  if (!harness.models.includes(harness.defaultModel) && harness.acceptsModel?.(harness.defaultModel) !== true) return say("its defaultModel is none of its models");
  const modes: unknown = harness.modes;
  if (modes !== undefined) {
    if (!isRecord(modes) || !isList(modes.options, 16) || modes.options.length === 0) return say("its modes have 1 to 16 options");
    const ids = new Set<string>();
    for (const option of modes.options) {
      if (!isRecord(option) || typeof option.id !== "string" || !OPTION_ID.test(option.id) || !isText(option.label, 60) || !isOptionalText(option.description, 300)) return say("each of its modes has an id (letters, digits, . _ : -), a label and at most a line of description");
      ids.add(option.id);
    }
    if (typeof modes.default !== "string" || !ids.has(modes.default)) return say("its default mode is one of its modes");
    if (modes.aliases !== undefined && (!isRecord(modes.aliases) || Object.keys(modes.aliases).length > 16 || !Object.entries(modes.aliases).every(([alias, id]) => OPTION_ID.test(alias) && typeof id === "string" && ids.has(id)))) return say("its mode aliases each name one of its modes");
  }
  if (harness.settings !== undefined) {
    if (!isList(harness.settings, 16)) return say("it has at most 16 settings");
    const keys = new Set<string>();
    for (const setting of harness.settings as unknown[]) {
      if (!isRecord(setting) || typeof setting.key !== "string" || !SETTING_KEY.test(setting.key) || keys.has(setting.key)) return say("each of its settings has its own key (letters and digits, starting with a lower-case letter)");
      keys.add(setting.key);
      if (!isText(setting.label, 60) || !isOptionalText(setting.description, 300) || !isText(setting.defaultLabel, 60)) return say(`its setting ${setting.key} has a label, a default's words and at most a line of description`);
      for (const flag of ["checkbox", "petOnly", "needsAccountConnectors"] as const) if (setting[flag] !== undefined && typeof setting[flag] !== "boolean") return say(`its setting ${setting.key}'s ${flag} is true or false`);
      if (setting.needsAccountConnectors === true && setting.key !== manifest.accountConnectors?.setting) return say(`its setting ${setting.key} turns the account's connectors on, which its manifest doesn't say (provides.harnesses[].accountConnectors.setting)`);
      if (!isList(setting.options, 64) || setting.options.length === 0 || !setting.options.every((option) => isRecord(option) && typeof option.id === "string" && OPTION_ID.test(option.id) && isText(option.label, 60) && isOptionalText(option.description, 300))) return say(`its setting ${setting.key} has 1 to 64 options, each an id (letters, digits, . _ : -) and a label`);
    }
  }
  const connectorSetting = manifest.accountConnectors?.setting;
  if (connectorSetting !== undefined && !((harness.settings ?? []) as readonly Record<string, unknown>[]).some((setting) => isRecord(setting) && setting.key === connectorSetting && setting.needsAccountConnectors === true)) return say(`its manifest turns the account's connectors on by setting ${connectorSetting}, which it describes as no such setting (needsAccountConnectors)`);
  if (!isList(harness.keys, 16)) return say("it has at most 16 key kinds");
  // Its kinds' shapes first: a literal of any of its kinds or uses may fit none of them (nor another harness's).
  for (const [index, kind] of (harness.keys as unknown[]).entries()) {
    const at = `its key kind ${index + 1}`;
    if (!isRecord(kind)) return say(`${at} is not one`);
    if (typeof kind.provider !== "string" || !manifest.providers.includes(kind.provider)) return say(`${at} is of a provider its manifest does not take`);
    if (!isText(kind.kind, 40)) return say(`${at}'s kind is what people call it, at most 40 characters`);
    const kindWords = plainWordsProblem(kind.kind, { code: false });
    if (kindWords) return say(`${at}'s kind ${kindWords}`);
    const match: unknown = kind.match;
    if (!isRecord(match) || typeof match.prefix !== "string" || match.prefix.length < 3 || match.prefix.length > 40 || !/^[\x21-\x7e]+$/.test(match.prefix)) return say(`${at} matches values by a prefix of 3 to 40 printable characters`);
    // A key's opening characters, shown as they are in its problem: never markup, an address, a mention or a host.
    const prefixWords = plainWordsProblem(match.prefix, { code: false });
    if (prefixWords) return say(`${at}'s prefix ${prefixWords}`);
    for (const bound of ["minLength", "maxLength"] as const) if (match[bound] !== undefined && (!Number.isInteger(match[bound]) || (match[bound] as number) < 1 || (match[bound] as number) > 10_000)) return say(`${at}'s ${bound} is a whole number from 1 to 10000`);
    if (kind.help !== undefined) {
      const help = keyHelp(kind.help, `${where}: ${at}'s help`);
      if ("problem" in help) return help.problem;
    }
  }
  const rules: KeyEnvRules = { prefixes: manifest.reservedEnv ?? [], kinds: [...known.kinds, ...(harness.keys as readonly { match: KeyKindSpec["match"] }[]).map((kind) => kind.match)], markers: known.markers };
  for (const [index, kind] of (harness.keys as unknown as Record<string, unknown>[]).entries()) {
    const problem = keyEnvProblem(kind.env, rules) ?? wireProblem(kind.wire, hosts, false, plain);
    if (problem) return say(`its key kind ${index + 1}: ${problem}`);
    for (const name of Object.keys(kind.env as object)) declared.names.add(name);
  }
  if (harness.accepts !== undefined) {
    if (!isList(harness.accepts, 4)) return say("it accepts the sign-ins of at most 4 credential sources");
    const used = new Set<string>();
    for (const use of harness.accepts as unknown[]) {
      if (!isRecord(use) || typeof use.source !== "string") return say("a source use of it names no credential source");
      const at = `its use of credential source ${use.source.slice(0, 40)}`;
      // One use per source: a key matches the first, and what was found of each is kept by source.
      if (used.has(use.source)) return say(`${at}: it is declared twice (one use per credential source)`);
      used.add(use.source);
      if (!sources.has(use.source)) return say(`${at}: this Household has no such credential source`);
      // Kept by source since P6.2 (`SourceValues`), but a built-in source declares no hosts for its tokens yet: another
      // harness's wire would take them wherever it names. Only its own harness, until P6.8.
      const reaches = sources.get(use.source)!;
      const harnesses = typeof reaches === "string" ? [reaches] : reaches.harnesses;
      if (!harnesses.includes(manifest.name)) return say(`${at}: that source's sign-ins reach only harness ${harnesses.join(", ")}`);
      // A key source's tokens go only to the hosts its shipped facts name (M8), whatever the harness's wire says.
      if (typeof reaches !== "string" && Array.isArray(use.wire)) {
        for (const each of use.wire as unknown[]) {
          const target = isRecord(each) ? targetOf(each.target) : undefined;
          if (target && !reaches.hosts.includes(formatTarget(target))) return say(`${at}: its wire goes to ${formatTarget(target)}, which is not among the hosts that source's tokens may go to`);
        }
      }
      if (!isText(use.kind, 40)) return say(`${at}: its kind is what people call it, at most 40 characters`);
      const useWords = plainWordsProblem(use.kind, { code: false });
      if (useWords) return say(`${at}: its kind ${useWords}`);
      if (use.withoutToken !== "empty" && use.withoutToken !== "refuse") return say(`${at}: its withoutToken is empty or refuse`);
      if (use.accountConnectors !== undefined && typeof use.accountConnectors !== "boolean") return say(`${at}: its accountConnectors is true or false`);
      if (!isFn(use.env)) return say(`${at}: its env is a function of the account`);
      // Asked once, here (a throw is the caller's to catch): its names and literals are kept from this answer, never
      // asked again.
      // Read once into a plain copy: what is checked is what its names and literals are kept from.
      const given: unknown = (use.env as (account: string) => unknown)(PROBE_ACCOUNT);
      const probed = envSnapshot(given);
      const literals = new Map<string, string>();
      const problem = keyEnvProblem(probed, rules, PROBE_ACCOUNT, literals) ?? wireProblem(use.wire, hosts, false, plain) ?? wireProblem(use.connectorWire, connectorHosts, true, connectorOnly);
      if (problem) return say(`${at}: ${problem}`);
      for (const name of Object.keys(probed as object)) declared.names.add(name);
      declared.literals.set(use.source, literals);
    }
  }
  // How a typed key is told to be one of its placeholders, its manifest's (read with the plugin on or off): every fixed
  // placeholder of its kinds among them, and an end for those its sign-ins make per account that can refuse no real key
  // or sign-in.
  if (Object.hasOwn(harness, "placeholderSuffix")) return say("its placeholders are declared in the manifest (provides.harnesses[].placeholders)");
  const unlisted = manifest.placeholders && (harness.keys as readonly { env: Record<string, string> }[]).flatMap((kind) => Object.values(kind.env)).find((value) => /household/i.test(value) && !manifest.placeholders!.values.includes(value));
  if (unlisted) return say("its manifest's placeholders.values leave out a placeholder of its key kinds (provides.harnesses[].placeholders)");
  const suffix = manifest.placeholders?.suffix;
  if (suffix !== undefined && (rules.kinds.some((kind) => fitsKeyShape(kind, suffix)) || rules.markers.some((prefix) => suffix.startsWith(prefix)))) return say("its manifest's placeholders.suffix looks like a key or a sign-in's reference, so it could refuse a real one");
  // Whether the account's connectors are on is core's variable (its manifest's `accountConnectors.env`): never one of its
  // keys' or sign-ins' (their env comes after it in a launch and would replace core's decision), nor its driver's.
  const connectorVariable = manifest.accountConnectors?.env;
  if (connectorVariable !== undefined && declared.names.has(connectorVariable)) return say(`its manifest's accountConnectors.env names ${connectorVariable}, a variable of one of its keys or sign-ins: whether the account's connectors are on is Household's to say`);
  // What its driver sets is its manifest's (`envNames`): never a variable of its keys, which Household sets itself.
  const keyVariable = (manifest.envNames ?? []).find((name) => declared.names.has(name));
  if (keyVariable) return say(`its manifest's envNames names ${keyVariable}, a variable of one of its keys (a placeholder or a fixed literal), which Household sets itself`);
  if (!isList(harness.credentialHeaders, 16)) return say("its credentialHeaders are at most 16 places");
  for (const each of harness.credentialHeaders as unknown[]) {
    if (!isRecord(each)) return say("a place of its credentialHeaders is not one");
    const target = targetOf(each.target);
    if (!target || !hosts.has(formatTarget(target))) return say(`its credentialHeaders name ${JSON.stringify(String(each.target).slice(0, 80))}, which is not among its manifest's hosts`);
    if (!isList(each.headers, 2) || each.headers.length === 0 || !each.headers.every((header) => typeof header === "string" && CREDENTIAL_HEADERS.has(header))) return say("its credentialHeaders name the headers that carry a key there: authorization, x-api-key or both");
  }
  const allowance: unknown = harness.allowance;
  if (allowance !== undefined) {
    if (!isRecord(allowance) || !isFn(allowance.read)) return say("its allowance reads headers (read)");
    const target = targetOf(allowance.target);
    if (!target || !hosts.has(formatTarget(target))) return say("its allowance is read from one of its manifest's hosts");
  }
  if (harness.expectedMisses !== undefined) {
    if (!isList(harness.expectedMisses, 16)) return say("it expects at most 16 misses");
    for (const miss of harness.expectedMisses as unknown[]) {
      if (!isRecord(miss) || !Number.isInteger(miss.status) || (miss.status as number) < 100 || (miss.status as number) > 599 || typeof miss.method !== "string" || !/^[A-Z]{3,7}$/.test(miss.method) || typeof miss.path !== "string" || !/^\/[\x21-\x7e]{0,299}$/.test(miss.path) || /[?#]/.test(miss.path)) return say("each miss it expects is a status, a method, a host of its manifest and a path without a query");
      const target = targetOf(miss.host);
      if (!target || !hosts.has(formatTarget(target))) return say("each miss it expects is on one of its manifest's hosts");
    }
  }
  if (harness.dialogWaitMs !== undefined && (!Number.isInteger(harness.dialogWaitMs) || harness.dialogWaitMs < 1 || harness.dialogWaitMs > 86_400_000)) return say("its dialogWaitMs is a whole number of milliseconds, at most a day");
  if (harness.setup !== undefined) {
    const setup = providerSetups(harness.setup, `${where}: its setup`);
    if ("problem" in setup) return setup.problem;
    for (const offered of setup.setup) {
      if (!manifest.providers.includes(offered.provider)) return say(`its setup offers ${offered.provider}, a provider its manifest does not take`);
      // Onboarding's loose first look at what is pasted (the kinds judge the key): it overlaps a kind's prefix, one
      // starting with the other, and is as long as a kind's prefix must be.
      for (const key of offered.keys) {
        if (key.prefix.length < 3) return say(`its setup's key ${key.id} starts with ${JSON.stringify(key.prefix)}: a prefix is at least 3 characters`);
        if (!(harness.keys as readonly { provider: string; match: { prefix: string } }[]).some((kind) => kind.provider === offered.provider && (kind.match.prefix.startsWith(key.prefix) || key.prefix.startsWith(kind.match.prefix)))) return say(`its setup's key ${key.id} starts with ${JSON.stringify(key.prefix)}, which overlaps none of its key kinds' prefixes of ${offered.provider}`);
      }
    }
  }
  return undefined;
}

const wireOf = (wire: readonly HarnessWire[]): Wire[] => wire.map(({ target, header, prefix }) => ({ target: targetOf(target)!, header, prefix }));

/** What core keeps of a harness's declared keys and hosts, after `describedHarnessProblem` passed: targets as endpoints. */
export interface HarnessKeys {
  keys: KeyKindSpec[];
  accepts: Omit<SourceUse, "marker">[];
  credentialHeaders: { target: Endpoint; headers: string[] }[];
  /** Every placeholder variable its kinds and uses name: core sets them, the harness never does (`harnessEnvProblem`). */
  keyNames: Set<string>;
}

/**
 * Why a source use's env for a real account does not hold, against what its check saw (`literals`: the probe's fixed
 * literals, by name), as the rest of a sentence about its placeholders (its separator included); undefined when it holds.
 */
function accountEnvProblem(given: Record<string, unknown> | undefined, account: string, names: ReadonlySet<string>, literals: ReadonlyMap<string, string>): string | undefined {
  if (!given) return ": its env is not a map of variables";
  const entries = Object.entries(given);
  if (entries.length === 0 || entries.length > 8) return ": its env names 1 to 8 variables";
  for (const [name, value] of entries) {
    if (!HARNESS_ENV_NAME.test(name)) return ": its env names a variable whose name is none";
    if (coreVariable(name)) return `: its env names ${name}, which Household sets itself (or which steers its bots' traffic)`;
    if (typeof value !== "string" || value.length === 0 || value.length > 4096 || UNPRINTABLE.test(value)) return `: its env's ${name} is not printable text of at most 4096 characters`;
    if (value.includes(SCHEME)) return `: its env's ${name} holds an address (://), which no key's env holds, placeholder or not`;
  }
  // Only the variables its check saw (the probe's): an account can't bring a proxy, core's own names or another's.
  if (entries.some(([name]) => !names.has(name))) return " set a variable its declaration does not have";
  for (const [name, value] of entries as [string, string][]) {
    // A literal at the check gives exactly that literal for every account: never the account, nor anything made of it.
    const literal = literals.get(name);
    if (literal !== undefined ? value !== literal : !isPlaceholder(value, account)) return literal !== undefined ? `: its env's ${name} is a fixed literal of its declaration, and gives something else for this account` : `: its env's ${name} is no placeholder: each holds the word household or the account`;
  }
  if (!entries.some(([, value]) => /household/i.test(value as string))) return ": its env holds no placeholder (a value with the word household), so the key would go nowhere";
  return undefined;
}

/**
 * The keys and hosts of a described harness (checked), as core's types: its key kinds, source uses and credential
 * headers. `declared`: its key env as its check found it (`describedHarnessProblem`): a source use's `env` is not asked
 * again here. A source use's `env` for a key's account runs as the plugin's code each time: its answer is checked
 * against the probe's (the same names; each literal the same, each placeholder still one), and a throw or a refusal is
 * that key's problem (`matchKey`), no one else's.
 */
export function harnessKeys(harness: DescribedHarness, declared: DeclaredKeyEnv): HarnessKeys {
  const keys = harness.keys.map((kind) => ({ provider: kind.provider, kind: kind.kind, match: { ...kind.match }, env: { ...kind.env }, wire: wireOf(kind.wire), ...(kind.help === undefined ? {} : { help: kind.help.trim() }) }));
  const accepts = (harness.accepts ?? []).map((use) => ({
    source: use.source, kind: use.kind, withoutToken: use.withoutToken,
    env: (account: string) => {
      // Read once into a plain copy (a getter or a Proxy gets no second say): what is checked is what is returned.
      const given = envSnapshot(use.env(account));
      const problem = accountEnvProblem(given, account, declared.names, declared.literals.get(use.source) ?? new Map());
      if (problem) throw new HouseholdError(`${harness.label}'s placeholders for this sign-in${problem}`);
      return given as Record<string, string>;
    },
    wire: wireOf(use.wire), ...(use.connectorWire ? { connectorWire: wireOf(use.connectorWire) } : {}),
    ...(use.accountConnectors === undefined ? {} : { accountConnectors: use.accountConnectors }),
  }));
  return { keys, accepts, credentialHeaders: harness.credentialHeaders.map(({ target, headers }) => ({ target: targetOf(target)!, headers: [...headers] })), keyNames: new Set(declared.names) };
}

/** `target` (a declared, checked one) as an endpoint. */
export const harnessTarget = (target: string): Endpoint => targetOf(target)!;

// ---- what a driver gives back --------------------------------------------------------------------------------------

/** The most text one event or answer field may carry (a turn's last message included). */
const TEXT_MAX = 1024 * 1024;
const text = z.string().max(TEXT_MAX);
const short = z.string().max(4096);
const identity = { call: short.optional(), input: short.optional(), turn: short.optional(), agent: short.optional() };
const action = z.strictObject({ kind: z.enum(["read", "write", "edit", "run", "search", "fetch", "delegate", "ask", "plan", "other"]), target: short.optional(), says: short.optional() });

/** An event as a harness may give it from `translate` (`AgentEvent`): anything else is dropped. */
const EVENT = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("session-started"), model: short.optional(), continues: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal("prompt-accepted"), text, turn: short.optional() }),
  z.strictObject({ kind: z.literal("tool-started"), tool: short, summary: text, action: action.optional(), internal: z.literal(true).optional(), ...identity }),
  z.strictObject({ kind: z.literal("tool-finished"), tool: short, ms: z.number().finite().nonnegative().optional(), failed: z.boolean().optional(), household: z.literal(true).optional(), turn: short.optional(), call: short.optional(), agent: short.optional() }),
  z.strictObject({ kind: z.literal("tool-review"), review: short, status: z.enum(["inProgress", "approved", "denied", "timedOut", "aborted"]), scope: short.optional(), call: short.optional(), turn: short.optional(), agent: short.optional() }),
  z.strictObject({ kind: z.literal("dialog-opened"), dialog: z.enum(["permission", "question", "plan", "form", "unknown"]), summary: text, ...identity }),
  z.strictObject({ kind: z.literal("dialog-closed"), ...identity }),
  z.strictObject({ kind: z.literal("dialog-hint"), summary: text }),
  z.strictObject({ kind: z.literal("notification"), text, audience: z.literal("chat").optional() }),
  z.strictObject({ kind: z.literal("turn-finished"), text, turn: short.optional() }),
  z.strictObject({ kind: z.literal("turn-failed"), error: text, turn: short.optional(), scope: z.literal("session").optional() }),
]);

/** The most events one payload may turn into. */
export const EVENTS_MAX = 64;

/** What `translate` gave, as core takes it: each event checked against the contract, what fails dropped. */
export function eventsOf(value: unknown): AgentEvent[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, EVENTS_MAX).flatMap((each) => { const parsed = EVENT.safeParse(each); return parsed.success ? [parsed.data as AgentEvent] : []; });
}

/** The most models a harness's picker may list (p6-design.md §2.3). */
export const MODELS_MAX = 200;
const MODEL = z.strictObject({
  id: z.string().regex(MODEL_ID),
  label: z.string().min(1).max(160).refine((value) => !UNPRINTABLE.test(value)),
  description: z.string().max(400).refine((value) => !UNPRINTABLE.test(value)).optional(),
  supportedReasoningEfforts: z.array(z.strictObject({ reasoningEffort: z.string().regex(OPTION_ID), description: z.string().max(400) })).max(16).optional(),
  defaultReasoningEffort: z.string().regex(OPTION_ID).optional(),
});

/**
 * What `listModels` gave (from the bot's VM, where the bot can forge it), as a picker: at most `MODELS_MAX`, each
 * shaped and its id one the harness accepts (`accepts`); undefined when it is no list.
 */
export function modelsOf(value: unknown, accepts: (id: string) => boolean): AgentModel[] | undefined {
  if (!Array.isArray(value) || value.length > MODELS_MAX) return undefined;
  return value.flatMap((each) => { const parsed = MODEL.safeParse(each); return parsed.success && accepts(parsed.data.id) ? [parsed.data as AgentModel] : []; });
}

/** What `isReady` gave, shaped: anything else is not ready. */
export function readyOf(value: unknown): { ready: boolean; output?: string; warning?: string } {
  if (!value || typeof value !== "object") return { ready: false };
  const { ready, output, warning } = value as Record<string, unknown>;
  return { ready: ready === true, ...(typeof output === "string" ? { output: output.slice(0, 64 * 1024) } : {}), ...(typeof warning === "string" ? { warning: warning.slice(0, 400) } : {}) };
}

/**
 * What `send` gave, shaped. Anything that is not a send's result is `stuck`: the text may sit in the agent's input,
 * so it is never typed again (the safe reading of an answer core cannot read).
 */
export function sendResultOf(value: unknown): SendResult {
  const result = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const reason = typeof result.reason === "string" && result.reason.trim() ? result.reason.slice(0, 300) : "the harness gave no reason";
  if (result.status === "sent") return { status: "sent" };
  if (result.status === "refused") return { status: "refused", reason, ...(result.blockedBy === "dialog" ? { blockedBy: "dialog" as const } : {}) };
  if (result.status === "stuck") return { status: "stuck", reason };
  return { status: "stuck", reason: "the harness's answer to a message could not be read" };
}

/** What `interrupt` gave, shaped: anything else `failed` (it could not tell it stopped). */
export function interruptOf(value: unknown): { status: "stopped" | "idle" | "failed" | "fenced"; leftover?: string } {
  const result = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const status = result.status === "stopped" || result.status === "idle" || result.status === "fenced" ? result.status : "failed";
  return { status, ...(status === "stopped" && typeof result.leftover === "string" ? { leftover: result.leftover.slice(0, 64 * 1024) } : {}) };
}

const SCREEN_DIALOG = z.strictObject({
  question: z.string().min(1).max(DIALOG_LIMITS.text),
  options: z.array(z.strictObject({ key: z.string().min(1).max(32), label: z.string().min(1).max(DIALOG_LIMITS.label), description: z.string().max(DIALOG_LIMITS.description).optional() })).min(1).max(16),
  drawn: z.string().max(64 * 1024).optional(),
});

/** What `screenDialog.read` gave, shaped; undefined when it is none. */
export function screenDialogOf(value: unknown): ScreenDialog | undefined {
  const parsed = SCREEN_DIALOG.safeParse(value);
  return parsed.success ? parsed.data as ScreenDialog : undefined;
}

/** What `screenDialog.choose` gave: anything else `not-taken` (a key may have gone; never pressed again). */
export const screenChoiceOf = (value: unknown): ScreenChoice => (["taken", "gone", "not-pressed", "not-taken", "fenced"].includes(value as string) ? value as ScreenChoice : "not-taken");

/*
 * What came of a plugin driver's `send`, `interrupt` or screen-dialog `choose`, decided by core from the call's record of
 * its commands (`CallRecord`, p6-design.md §2.8, N1): which ones its driver marked as writing to the agent's input, which
 * were spawned, which were refused (a fence, the activation's end, a backup's freeze). Its own word stands, unless the
 * record says otherwise:
 * - a command of it was refused and none that writes was spawned (before the refusal or after it): nothing was typed or
 *   pressed, whatever it says (but `sent`): `refused` (the messages stay queued), `fenced`;
 * - one that writes was spawned: what it typed may sit in the agent's input, so it is never typed again: a `refused`
 *   after a refused command is `stuck`, and a `fenced` is `failed` (`interrupt`) or unknown (`choose`: a throw).
 * A call cut off (its activation ended, its driver gave no answer in time) or that threw is decided the same way.
 */

/** Nothing of the call was typed or pressed, and a command of it was refused: how (`frozen`, `fenced`). */
const untyped = (record: CallRecord) => (record.typed() ? undefined : record.refusedAny());

/** What a plugin's `send` comes to: its result as shaped (`undefined`: it threw), its record. */
export function sendDecided(result: SendResult | undefined, record: CallRecord): SendResult {
  // A `sent` stands even then: taken back, a message typed by a command its driver forgot to mark would be typed twice.
  const refused = result?.status === "sent" ? undefined : untyped(record);
  if (refused) return { status: "refused", reason: refused === "frozen" ? "its VM is paused for a backup; nothing was typed" : "sending was stopped before anything was typed" };
  if (result === undefined) return record.typed() ? { status: "stuck", reason: "its harness failed once typing had begun" } : { status: "refused", reason: "its harness failed before anything was typed" };
  if (result.status === "refused" && record.typed() && record.refusedAny()) return { status: "stuck", reason: `${result.reason} (once typing had begun)` };
  return result;
}

/** What a plugin's `send` cut off comes to: refused while nothing was typed; else `stuck`. */
export const sendCut = (record: CallRecord, why: string): SendResult =>
  record.typed() ? { status: "stuck", reason: `${why} once typing had begun` } : { status: "refused", reason: `${why} before anything was typed` };

/** What a plugin's `interrupt` comes to (`undefined`: it threw). */
export function interruptDecided(result: ReturnType<typeof interruptOf> | undefined, record: CallRecord): ReturnType<typeof interruptOf> {
  if (untyped(record)) return { status: "fenced" };
  if (result === undefined) return { status: "failed" };
  if (result.status === "fenced" && record.typed()) return { status: "failed" };
  return result;
}

/** What a plugin's `interrupt` cut off comes to: `fenced` while nothing was pressed; else it could not tell (`failed`). */
export const interruptCut = (record: CallRecord): ReturnType<typeof interruptOf> => (record.typed() ? { status: "failed" } : { status: "fenced" });

/** What a plugin's `choose` comes to (`undefined`: it threw, or was cut off): `fenced` while nothing was pressed; unknown (a throw) once something was. */
export function choiceDecided(result: ScreenChoice | undefined, record: CallRecord): ScreenChoice {
  if (untyped(record) || (result === undefined && !record.typed())) return "fenced";
  if (result === undefined || (result === "fenced" && record.typed())) throw new HouseholdError("its harness stopped while answering the dialog: whether its key was pressed is unknown");
  return result;
}

const QUESTION = z.strictObject({ text: z.string().min(1).max(DIALOG_LIMITS.text), options: z.array(z.strictObject({ label: z.string().min(1).max(DIALOG_LIMITS.label), description: z.string().max(DIALOG_LIMITS.description).optional() })).max(DIALOG_LIMITS.options), multiSelect: z.boolean() });
const DIALOG = z.union([
  z.strictObject({ kind: z.literal("questions"), questions: z.array(QUESTION).min(1).max(DIALOG_LIMITS.questions), input: short.optional() }),
  z.strictObject({ kind: z.literal("plan"), plan: z.string().max(DIALOG_LIMITS.plan), input: short.optional() }),
  z.strictObject({ kind: z.literal("permission"), tool: short, detail: text, about: text.optional(), input: short.optional() }),
]);

/** What `dialogs.ask` gave, shaped; undefined when it is none (the dialog stays in the agent's session). */
export function dialogOf(value: unknown): DialogQuestion | undefined {
  if (value === undefined) return undefined;
  const parsed = DIALOG.safeParse(value);
  return parsed.success ? parsed.data as DialogQuestion : undefined;
}

const ALLOWANCE = z.strictObject({
  at: z.number().finite(),
  windows: z.array(z.strictObject({ name: z.string().min(1).max(32), utilization: z.number().finite().min(0).max(100), resetsAt: z.number().finite(), status: z.string().max(64).optional() })).max(8),
  overage: z.strictObject({ status: z.string().max(64), utilization: z.number().finite().min(0).max(100).optional() }).optional(),
});

/** What an allowance's `read` gave, in range; undefined when it is none. */
export function allowanceOf(value: unknown): Allowance | undefined {
  if (value === undefined) return undefined;
  const parsed = ALLOWANCE.safeParse(value);
  return parsed.success ? parsed.data as Allowance : undefined;
}
