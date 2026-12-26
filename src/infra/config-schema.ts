import { Document } from "yaml";
import { migrateHouseSecrets } from "./config-migrations";
import { houseInboxesSchema } from "../core/house-inboxes";
import { featureSwitchesSchema, previewSettingsSchema } from "../core/house-features";
import { workspaceResourcesSchema, petCpuSchema, petMemorySchema } from "../core/resources";
import { validTimezone } from "../core/timezone";
import { z } from "zod";
import { issueField, splitFields, type ChannelConfig, type ChannelKinds } from "../core/channels";
import { CREDENTIAL_MAX, credentialSchema, TOO_LARGE } from "../core/config-fields";
import { emojiOf } from "../core/emoji";
import { environmentSetupProblem } from "../core/environment";
import { lifecycleSchema } from "../core/lifecycle";
import { OwnerError } from "../core/errors";
import type { Household, Owner } from "../core/household";
import { DEFAULT_SECRET_HEADER, envProblem, secretHost } from "../core/secrets";
import { sourceHeaderProblem } from "../core/secret-sources";
import { botReference, NAME_PATTERN, PET_NAME_HINT, PET_NAME_PATTERN } from "../core/names";
import { allowEntryError, parseAllowEntry, parseEndpoint } from "../core/network-policy";
import { volumeFieldsSchema, volumePathProblem } from "../core/volumes";
import type { ConfigIssue, WorkspaceProblem } from "../core/workspace-problems";

const name = z.string().regex(NAME_PATTERN, `must match ${NAME_PATTERN.source}`);
/** A bot's own name (its entry's key). */
const ownPetName = z.string().regex(PET_NAME_PATTERN, PET_NAME_HINT);
/** A field that names a bot (`BOT_REFERENCE`): its deletion clears it. */
const petName = botReference(z.string().regex(PET_NAME_PATTERN, PET_NAME_HINT));

const endpoint = z.string().transform((text, ctx) => {
  const parsed = parseAllowEntry(text);
  if (parsed) return parsed;
  ctx.addIssue({ code: "custom", message: allowEntryError(text) });
  return z.NEVER;
});

// A key with no value (`pets:`) is YAML null; read it as empty.
// A grant the owner approved from a pet's request in chat: one exact host, reaching public addresses only.
const granted = z.string().transform((text, ctx) => {
  const parsed = parseEndpoint(text);
  if (parsed) return { ...parsed, reach: "public" as const };
  ctx.addIssue({ code: "custom", message: `'${text}' is not host or host:port: a grant names one exact host` });
  return z.NEVER;
});

const list = <T extends z.ZodType>(item: T) => z.array(item).nullish().transform((value) => value ?? []);
const map = <T extends z.ZodType>(value: T, key: z.ZodString = name) => z.record(key, value).nullish().transform((record) => record ?? {});

// An alias is matched at the start of a message, before `,` `:` or a line break, so it holds none of them.
const alias = z.string().trim().min(1).max(64).regex(/^[^,:\r\n]+$/, "an alias has no , : or line break");

// A pet's mark: one emoji (a ZWJ sequence, a skin tone, a flag is one), nothing else; read fully qualified (❤ → ❤️).
// YAML takes an unquoted `#` for a comment: `emoji: #️⃣` is null, so it says how to write it.
const emoji = z.string().nullable().transform((text, ctx) => {
  const found = text === null ? undefined : emojiOf(text.trim());
  if (found) return found;
  ctx.addIssue({ code: "custom", message: text === null ? 'emoji is empty; quote it in YAML, e.g. emoji: "#️⃣"' : "must be one emoji (🦉, 👩‍💻, 🤖 …), nothing else" });
  return z.NEVER;
});

const setup = z.string().superRefine((script, ctx) => {
  const problem = environmentSetupProblem(script);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});
const environment = z.strictObject({ setup: setup.optional(), onStart: setup.optional() });

// Display names accept any language, punctuation and emoji, on one printable line.
const petTitle = z.string().trim().min(1).max(64).regex(/^[^\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]+$/u, "a display name is plain text on one line (no control or direction characters)");

/**
 * Where a bot's Household posts that belong to no conversation go (`Pet.home`): `web`, or the `chat` of one of its
 * channels, as that channel's own field gives it (a Telegram id may be a bare YAML number). Which it names is checked
 * against the channels when the config is applied: one that names nothing counts as unset, with a warning.
 */
const petHome = z.union([z.string(), z.number().int().safe()]).transform((value) => String(value).trim()).pipe(z.string().min(1, "home is empty: leave it out for the default").max(256));

// `sibling:` (null) is a pet with all defaults. Emoji and title go into a thread name (Telegram: ≤ 128).
// An agent's own settings (`AgentAdapter.settings`): camelCase keys, short values; which keys and values are right
// is the agent's to say (`agentOf`), not the file's shape.
const settingKey = z.string().regex(/^[a-z][a-zA-Z0-9]{0,31}$/, "a setting's key is a camelCase identifier");
const settings = z.record(settingKey, z.string().trim().min(1).max(64)).optional();
const pet = z
  .strictObject({ cpus: petCpuSchema.optional(), memoryMiB: petMemorySchema.optional(), enabled: z.boolean().optional(), environment: environment.optional(), lifecycle: lifecycleSchema.optional(), agent: name.optional(), model: z.string().trim().min(1).max(64).optional(), reasoningEffort: z.string().trim().min(1).max(64).optional(), mode: z.string().trim().min(1).max(64).optional(), settings, key: name.optional(), title: petTitle.optional(), emoji: emoji.optional(), aliases: list(alias), home: petHome.optional() })
  .nullable()
  .transform((value) => value ?? { aliases: [] });

/**
 * An owner's id as the config writes it: a number (a Telegram user id; one past 2^53 is rounded by YAML, so it
 * must be quoted) or a string (later: a phone number), trimmed; what is not an id says why.
 */
export function ownerIdOf(value: unknown): { id: string } | { problem: string } {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return { problem: TOO_LARGE };
    return value >= 0 ? { id: String(value) } : { problem: "an owner id is not negative" };
  }
  if (typeof value === "string" && value.trim() && value.trim().length <= 64) return { id: value.trim() };
  return { problem: "an owner id is a number or a string (64 characters at most)" };
}

/** A note's rule (an owner's, a channel's, a key's): plain text on one line, 200 characters at most. */
export const NOTE_MAX = 200;
/** What a note never holds: control characters (a tab is fine), line and paragraph separators, bidi overrides and isolates. */
const NOT_IN_A_NOTE = /(?!\t)[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
/** Whether `text` is fit for a note (trimmed); what is wrong with it otherwise. */
export function noteProblem(text: string): string | undefined {
  if (text.length > NOTE_MAX) return `a note is ${NOTE_MAX} characters at most`;
  if (NOT_IN_A_NOTE.test(text)) return "a note is plain text on one line (no control or direction characters)";
  return undefined;
}
// `note: ""` and `note:` (null) are no note. The check apart from the trim: in a union, a failing transform would
// hide its message.
const noteText = z
  .string()
  .nullish()
  .superRefine((text, ctx) => {
    const problem = text?.trim() ? noteProblem(text.trim()) : undefined;
    if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
  });
const noteOf = (text: string | null | undefined) => text?.trim() || undefined;
const note = noteText.transform(noteOf);

/** The old shapes (a bare id; `- telegram: <id>`) as the map they become, in block YAML; an id YAML rounded is not printed. */
function ownersReplacement(items: unknown[]): string {
  const byPlatform = new Map<string, string[]>();
  for (const item of items) {
    const [platform, value] = item !== null && typeof item === "object" ? (Object.entries(item)[0] ?? ["telegram", undefined]) : ["telegram", item];
    const found = ownerIdOf(value);
    const shown = "id" in found ? found.id : '"<the id, quoted>"';
    byPlatform.set(platform, [...(byPlatform.get(platform) ?? []), shown]);
  }
  return [...byPlatform].map(([platform, ids]) => `    ${platform}:\n${ids.map((id) => `      - ${id}`).join("\n")}`).join("\n");
}

// An owner's id: a number or a string (anything else fails on its type, so the union below says what the other
// shape is), checked by `ownerIdOf`. Checks, not transforms, inside the union: a failing transform would hide its message.
const ownerId = z
  .custom<number | string>((value) => typeof value === "number" || typeof value === "string", { message: "an owner id is a number or a string" })
  .superRefine((value, ctx) => {
    const found = ownerIdOf(value);
    if (!("id" in found)) ctx.addIssue({ code: "custom", message: found.problem });
  });
const SHAPE = "an owner is an id, or {id, note}";
/** An owner in a platform's list: its id bare, or `{id, note}`. */
const ownerItem = z
  .union([z.strictObject({ id: ownerId, note: noteText }, { error: (issue) => (issue.code === "unrecognized_keys" ? SHAPE : undefined) }), ownerId], { error: SHAPE })
  .transform((item) => {
    const [id, said] = typeof item === "object" ? [item.id, noteOf(item.note)] : [item, undefined];
    return { id: (ownerIdOf(id) as { id: string }).id, note: said };
  });
/** A platform's owners: a list; one bare item (`telegram: 777`) is a list of one. */
const ownerItems = (ids: unknown) => (ids === null || ids === undefined ? z.array(ownerItem).safeParse([]) : Array.isArray(ids) ? z.array(ownerItem).safeParse(ids) : ownerItem.transform((item) => [item]).safeParse(ids));

// The house's owners by platform: `owners: {telegram: [100200300, {id: 777, note: Vera}]}` (a platform, then the ids
// it knows them by, each bare or with a note of the owner's). Any platform's name: whether this build has the platform,
// and whether an id is one of its, is the app's check (its adapter's); one it does not have is kept, and matches nobody.
const owners = z.unknown().transform((value, ctx): Owner[] => {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    ctx.addIssue({ code: "custom", message: `owners are listed by platform now; write:\n  owners:\n${ownersReplacement(value)}` });
    return z.NEVER;
  }
  if (typeof value !== "object") {
    ctx.addIssue({ code: "custom", message: "owners are a map of platform to ids, e.g. owners: {telegram: [100200300]}" });
    return z.NEVER;
  }
  const found: Owner[] = [];
  for (const [platform, ids] of Object.entries(value)) {
    const items = ownerItems(ids);
    if (!items.success) {
      for (const issue of items.error.issues) ctx.addIssue({ code: "custom", path: [platform, ...issue.path], message: issue.message });
      continue;
    }
    for (const { id, note: said } of items.data) found.push({ platform, id, ...(said === undefined ? {} : { note: said }) });
  }
  return found;
});
const people = z.strictObject({ owners });

export { CREDENTIAL_MAX };
const credential = credentialSchema;
// An owner's secret goes only into a header, where it may hold spaces (`Basic …`, `Token token=…`), never at its ends.
const secretValue = z.string().trim().min(1, "a secret's value is empty").max(CREDENTIAL_MAX, `a secret's value is longer than ${CREDENTIAL_MAX} characters`).regex(/^[\x20-\x7e]+$/, "a secret's value is printable ASCII");

/**
 * Refuses, where it is (`ctx`, at `path`), each whole number past 2^53 written bare inside `value`: one YAML has rounded
 * already, which an edit anywhere would write back rounded. For what this build passes through unread (a channel's own
 * fields, a plugin's section), as an owner's id is refused. Each map or list once: a YAML alias may name one inside
 * itself (`&a [*a]`), and the settings are anyone's.
 */
function refuseRounded(value: unknown, path: PropertyKey[], ctx: z.RefinementCtx): void {
  const seen = new Set<object>();
  const walk = (at: unknown, where: PropertyKey[]) => {
    if (typeof at === "number" && Number.isInteger(at) && !Number.isSafeInteger(at)) ctx.addIssue({ code: "custom", path: where, message: TOO_LARGE });
    if (at === null || typeof at !== "object" || seen.has(at)) return;
    seen.add(at);
    if (Array.isArray(at)) at.forEach((item, index) => walk(item, [...where, index]));
    else for (const [key, item] of Object.entries(at)) walk(item, [...where, key]);
  };
  walk(value, path);
}

/**
 * Sections reserved for plugins (`plugins.<id>`: Household-wide, and a workspace's own): core reads nothing in them. It
 * checks only that `plugins` itself is a map (a plugin's own entry may be anything) and that no whole number in it is
 * one YAML has rounded; an edit anywhere keeps its values and comments.
 */
const plugins = z.record(z.string(), z.unknown()).nullish().superRefine((value, ctx) => refuseRounded(value, [], ctx));

/**
 * A channel as the config has it: its kind, by name, and what every channel has (its name, note, bots and default),
 * with the rest of it (its `chat`, its token, whatever else its kind has) passed through untouched: its kind's
 * adapter reads and checks that (`ChannelKindSpec.schema`, `parseHousehold`), so a kind this build does not know, or
 * fields its kind refuses, never make the config unreadable.
 */
const COMMON = new Set(["kind", "name", "note", "pets", "default"]);
const channel = z.looseObject({
  // Any name: one this build does not know makes the channel unavailable (`readChannel`), never the config unreadable;
  // one with a `:` or past 64 characters has a key of its own kind (`channelKey`), and is shown as no name (`shownKind`).
  kind: z.string().min(1, "a channel's kind is empty"),
  name: z.string().trim().min(1).max(64).optional(),
  note,
  pets: list(petName),
  default: petName.optional(),
}).superRefine((value, ctx) => {
  // In any of the channel's own fields (its kind's, read or not).
  refuseRounded(Object.fromEntries(Object.entries(value).filter(([key]) => !COMMON.has(key))), [], ctx);
});

const houseNames = z.array(name).min(1).optional();
// Any provider's name: one no harness of this build takes leaves the key unavailable (`keyFor`), never the config unreadable.
const key = z.strictObject({ provider: z.string().trim().min(1, "a key's provider is empty").max(64), value: credential("a key's value"), note, houses: houseNames, allowOverage: z.boolean().optional() });
const secretHostEntry = z.string().transform((text, ctx) => {
  const found = secretHost(text);
  if ("host" in found) return found;
  ctx.addIssue({ code: "custom", message: found.problem });
  return z.NEVER;
});

export const sideworkerProfilesSchema = z.array(z.strictObject({
  name, agent: name, key: name,
  model: z.string().trim().min(1).max(64).optional(),
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
  mode: z.string().trim().min(1).max(64).optional(),
})).superRefine((profiles, ctx) => {
  const names = new Set<string>();
  for (const [index, profile] of profiles.entries()) {
    if (names.has(profile.name)) ctx.addIssue({ code: "custom", path: [index, "name"], message: "Profile names must be unique within a workspace" });
    names.add(profile.name);
  }
});

export const scoutLimitsSchema = z.strictObject({
  maxScouts: z.number().int().min(0).max(64).optional(),
  cpus: petCpuSchema.optional(),
  memoryMiB: petMemorySchema.optional(),
}).transform(({ maxScouts: _legacy, ...resources }) => resources);
/** The agent every scout of a house runs on. */
export const scoutAgentSchema = z.strictObject({
  agent: name, key: name,
  model: z.string().trim().min(1).max(64).optional(),
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
  mode: z.string().trim().min(1).max(64).optional(),
});
export const scoutDefinitionSchema = z.strictObject({
  name, title: petTitle.optional(), emoji: emoji.optional(),
  description: z.string().trim().min(1).max(1000),
  instructions: z.string().max(100_000).default(""),
  capabilities: z.array(name).max(32).default([]).refine(names => new Set(names).size === names.length, "A capability is listed twice"),
  workspace: z.strictObject({
    repo: z.string().trim().max(2048).refine(repo => { try { return new URL(repo).protocol === "https:"; } catch { return false; } }, "Use an https:// repository URL"),
    branch: z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9._\/-]+$/, "A branch name").optional(),
  }).optional(),
  agent: scoutAgentSchema.optional(),
  resources: z.strictObject({ cpus: petCpuSchema.optional(), memoryMiB: petMemorySchema.optional() }).optional(),
  /** Bots that run it without asking; the house checks they are its bots and that the scout's network is closed. */
  routine: z.array(petName).max(64).refine(names => new Set(names).size === names.length, "A bot is listed twice").optional(),
});
export const scoutDefinitionsSchema = z.array(scoutDefinitionSchema).superRefine((scouts, ctx) => {
  if (new Set(scouts.map(scout => scout.name)).size !== scouts.length) ctx.addIssue({ code: "custom", message: "Scout names must be unique within a workspace" });
});

/**
 * Fields earlier scouts carried and blueprints do not: their own keys, login, files, setup and network (v1); who may
 * call them (every run is approved now). An earlier scout's agent (a name, with key, model… beside it) and resources
 * were required, not chosen: they go too, and it runs on the house's. Dropped on load, not migrated; the entry
 * stays, so the YAML and the parsed list keep the same order (edits address scouts by index).
 */
const LEGACY_SCOUT_FIELDS = ["setup", "network", "secrets", "login", "files", "call", "key", "model", "reasoningEffort", "mode"];
const legacyScout = (scout: Record<string, unknown>) => typeof scout.agent === "string"
  ? Object.fromEntries(Object.entries(scout).filter(([key]) => !LEGACY_SCOUT_FIELDS.includes(key) && key !== "agent" && key !== "resources"))
  : Object.fromEntries(Object.entries(scout).filter(([key]) => !LEGACY_SCOUT_FIELDS.includes(key)).map(([key, value]) => [key, key === "resources" ? withoutTimeout(value) : value]));
/** Scouts once had a maximum run time; now they run until they finish or are stopped. The config store drops it. */
const withoutTimeout = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "timeoutMinutes")) : value;
const scoutsInput = z.preprocess((raw) => Array.isArray(raw) ? raw.map(scout => scout && typeof scout === "object" ? legacyScout(scout as Record<string, unknown>) : scout) : raw, scoutDefinitionsSchema);

// Port 0: any free port (tests).
const port = z.number().int().min(0).max(65535).optional();
const daemon = z.strictObject({ agentPort: port, webPort: port });


/**
 * The schemas that check environment variable names (a secret's, a capability key's): household.yaml as written and a
 * capability, for `reservedEnv`, the prefixes the harnesses keep for themselves (`envProblem`).
 */
export function configSchemas(reservedEnv: readonly string[]) {
  const secret = z.strictObject({
    value: secretValue,
    hosts: z.array(secretHostEntry).min(1, "a secret needs at least one host"),
    header: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{1,64}$/, "a header name: letters, digits and -").optional(),
    env: z.string().superRefine((text, ctx) => { const problem = envProblem(text, reservedEnv); if (problem) ctx.addIssue({ code: "custom", message: problem }); }),
    onlyForCapabilities: z.array(name).optional(),
    note,
  }).superRefine((secret, ctx) => {
    // A value a credential source gives goes only in a header that carries it to the secret's hosts (p4-design.md §5.2).
    const problem = sourceHeaderProblem(secret.value, secret.header ?? DEFAULT_SECRET_HEADER);
    if (problem) ctx.addIssue({ code: "custom", path: ["header"], message: problem });
  });
  // A secret written for v1 scouts (onlyForScouts) stays restricted, to no capability, until its owner picks some.
  const secretInput = z.preprocess((raw) => {
    if (!raw || typeof raw !== "object" || !("onlyForScouts" in raw)) return raw;
    const { onlyForScouts: _old, ...rest } = raw as Record<string, unknown>;
    return { onlyForCapabilities: [], ...rest };
  }, secret);
  const capabilityKey = z.discriminatedUnion("via", [
    z.strictObject({ secret: name, via: z.literal("gateway") }),
    z.strictObject({ secret: name, via: z.literal("vm"), env: z.string().superRefine((value, ctx) => { const problem = envProblem(value, reservedEnv); if (problem) ctx.addIssue({ code: "custom", message: problem }); }) }),
  ]);
  const capabilityDefinitionSchema = z.strictObject({
    name,
    description: z.string().trim().max(1000).default(""),
    install: z.string().max(100_000).default(""),
    network: z.strictObject({ any: z.boolean().default(true), allow: list(endpoint) }).default({ any: true, allow: [] }),
    // Exact hosts only: a wildcard would open setup to hosts anyone can set up.
    installHosts: list(endpoint).refine(entries => entries.every(entry => !entry.host.startsWith("*")), "Install hosts are exact hosts, without wildcards").optional(),
    keys: z.array(capabilityKey).max(32).default([]),
    owner: name.optional(),
  }).superRefine((capability, ctx) => {
    const ids = capability.keys.map(key => key.secret);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", path: ["keys"], message: "A secret is listed twice" });
    if (!capability.network.any && capability.network.allow.length === 0) ctx.addIssue({ code: "custom", path: ["network"], message: "Name at least one host, or choose Any" });
  });
  const capabilityDefinitionsSchema = z.array(capabilityDefinitionSchema).superRefine((capabilities, ctx) => {
    if (new Set(capabilities.map(capability => capability.name)).size !== capabilities.length) ctx.addIssue({ code: "custom", message: "Capability names must be unique within a workspace" });
  });
  const house = z.strictObject({
    secrets: map(secretInput),
    resources: workspaceResourcesSchema.optional(),
    inboxes: houseInboxesSchema.optional(),
    capabilities: capabilityDefinitionsSchema.optional(),
    scouts: scoutsInput.optional(),
    scoutLimits: z.preprocess(withoutTimeout, scoutLimitsSchema).optional(),
    scoutAgent: scoutAgentSchema.optional(),
    /** Legacy: the capabilities pets once assembled a scout from. The config store turns it into the General scout. */
    defaultScout: z.unknown().optional(),
    features: featureSwitchesSchema.optional(),
    preview: previewSettingsSchema.optional(),
    /** Legacy: sideworkers' default VM size. Bots size each one now; dropped on load, and migration 6 removes it. */
    sideworkerLimits: z.unknown().optional(),
    sideworkerProfiles: sideworkerProfilesSchema.optional(),
    volumes: map(volumeFieldsSchema.superRefine((volume, ctx) => {
      const problem = volumePathProblem(volume.path);
      if (problem) ctx.addIssue({ code: "custom", path: ["path"], message: problem });
    })),
    network: z.strictObject({ allow: list(endpoint), granted: list(granted) }),
    pets: map(pet, ownPetName),
    people: people.nullish(),
    channels: list(channel),
    plugins,
  });

  /** household.yaml as written (an empty file is YAML null too). */
  const householdFileSchema = z.strictObject({ version: z.number().int().min(0).optional(), timezone: z.string().max(100).refine(validTimezone, "Expected an IANA timezone").optional(), daemon: daemon.optional(), keys: map(key), houses: map(house), plugins }).nullable();
  return { householdFile: householdFileSchema, capabilityDefinition: capabilityDefinitionSchema };
}
/** `configSchemas`' answer. */
export type ConfigSchemas = ReturnType<typeof configSchemas>;

export type { ConfigIssue };

/**
 * household.yaml would not be a valid config: the owner reads where (`source`, its path) and what (`issues`). A
 * bot reads none of it, but for what its own edit broke (`stage` "edit": the config was valid when the edit
 * read it, under the same lock) inside what that edit wrote (`touched`, paths into the document): a draft's dry run.
 */
export class ConfigInvalid extends OwnerError {
  constructor(
    readonly source: string,
    /** The owner's words for `list`. */
    readonly issues: string,
    readonly list: ConfigIssue[] = [],
    readonly stage: "read" | "edit" = "read",
    readonly touched: PropertyKey[][] = [],
  ) { super(`invalid config ${source}:\n${issues}`); }
}

/** Issues as a schema says them, each with where (`z.prettifyError`'s words). */
export const issuesText = (issues: readonly ConfigIssue[]) => z.prettifyError({ issues });

/**
 * What the config's own check refuses of a workspace (`workspaceProblems`), as an edit that adds them is told: a
 * channel's fields its kind refuses as the schema says them (with where); else each of the rest on a line.
 */
export function problemsInvalid(source: string, problems: readonly WorkspaceProblem[], touched: PropertyKey[][] = []): ConfigInvalid {
  const fields = problems.filter((problem) => problem.fields).map(({ issue }) => issue);
  if (fields.length) return new ConfigInvalid(source, issuesText(fields), fields, "edit", touched);
  return new ConfigInvalid(source, problems.map(({ issue }) => `✖ ${issue.message}`).join("\n"), problems.map(({ issue }) => issue), "edit", touched);
}

/**
 * What a channel's kind does not let it be as written, for one this build does not know (`ChannelKindSpec.schema`):
 * what an edit that writes one is refused with, as the schema said it before kinds were their adapters'.
 */
export function unknownKindIssue(kinds: ChannelKinds, path: PropertyKey[]): ConfigIssue {
  // The kinds a config may list, in the registry's order.
  const known = [...kinds.values()].filter((spec) => spec.schema).map((spec) => `'${spec.kind}'`);
  return { path: [...path, "kind"], message: `Invalid discriminator value. Expected ${known.join(" | ")}` };
}

/** A field the file holds, as text when it is text or a number (a chat id YAML keeps as a number); else empty. */
const asText = (value: unknown) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/**
 * A channel as household.yaml has it (`channel`: what every channel has; `own`: the rest, untouched), read by its kind
 * (`kinds`): its own fields as its kind's schema reads them; else kept as written and marked `unavailable`: of a kind
 * `kinds` does not know (or one no config lists: built in), or with fields its kind refuses (`issues`, at `path`).
 */
function readChannel(kinds: ChannelKinds, path: PropertyKey[], channel: { kind: string; name?: string; note?: string; pets: string[]; default?: string }, own: Record<string, unknown>): ChannelConfig {
  const common = { kind: channel.kind, ...(channel.name === undefined ? {} : { name: channel.name }), ...(channel.note === undefined ? {} : { note: channel.note }), pets: channel.pets, ...(channel.default === undefined ? {} : { default: channel.default }) };
  // Its identity as the file has it, for a channel whose kind does not read it: its key (its places) and its bot.
  const identity = { token: asText(own.token), chat: asText(own.chat) };
  const spec = kinds.get(channel.kind);
  if (!spec) return { ...common, ...identity, unavailable: { cause: "kind" } };
  if (!spec.schema) return { ...common, ...identity, unavailable: { cause: "fields", issues: [unknownKindIssue(kinds, path)] } };
  const read = spec.schema.safeParse(own);
  // Its plugin's code threw while reading it (the host's issue says so, by ref): the plugin's failure, not the owner's
  // settings: the channel stays closed and its workspace runs.
  const failed = read.success ? undefined : (read.error.issues.map((issue) => (issue as { params?: { pluginFailed?: unknown; label?: unknown; ref?: unknown } }).params).find((params) => typeof params?.pluginFailed === "string"));
  if (failed) return { ...common, ...identity, unavailable: { cause: "plugin", plugin: typeof failed.label === "string" ? failed.label : String(failed.pluginFailed), ...(typeof failed.ref === "string" ? { ref: failed.ref } : {}) } };
  if (!read.success) {
    // A field missing is said so, not as the schema's type words ("expected string, received undefined").
    const issues = read.error.issues.map((issue) => ({ path: [...path, ...issue.path], message: issue.path.length === 1 && own[String(issue.path[0])] === undefined ? "required" : issue.message }));
    // What it took of its fields, no secret among them, as the file has them: a form shows them while the rest is fixed.
    const refused = new Set(issues.map(issueField));
    const readable = Object.fromEntries([spec.chat, ...spec.fields].flatMap(({ key, secret }) => {
      const value = own[key];
      return secret || refused.has(key) || (typeof value !== "string" && typeof value !== "number") ? [] : [[key, String(value)]];
    }));
    // Its switch to forward General, when its kind has one and took it: an edit that fixes the rest keeps it as it is.
    const forwarding = spec.forwardsGeneral && typeof own.forwardGeneral === "boolean" && !refused.has("forwardGeneral") ? { forwardGeneral: own.forwardGeneral } : {};
    return { ...common, ...identity, ...forwarding, unavailable: { cause: "fields", issues, ...(Object.keys(readable).length ? { readable } : {}) } };
  }
  // Its token and chat as its kind read them (trimmed, a chat id as text); what core does not name, as its `fields`.
  return { ...common, ...splitFields(read.data) };
}

/** The names of a `plugins` map's sections, when it has any: nothing of what they hold. */
const sectionsOf = (plugins: Record<string, unknown> | null | undefined): { pluginSections?: string[] } => {
  const names = Object.keys(plugins ?? {});
  return names.length ? { pluginSections: names } : {};
};

/**
 * Validates the plain-JS form of household.yaml and turns it into the domain model. A channel's own fields are its
 * kind's to read (`kinds`, the registry's: `readChannel`); what keeps a workspace from applying though the config reads
 * (`workspaceProblems`) is the daemon's to pause it for and an edit's to refuse, not a reason to refuse the config.
 */
export function parseHousehold(raw: unknown, source: string, kinds: ChannelKinds, schemas: ConfigSchemas): Household {
  if (raw && typeof raw === "object" && "secrets" in raw && (!("version" in raw) || Number(raw.version) < 4)) {
    const doc = new Document(raw);
    migrateHouseSecrets(doc);
    raw = doc.toJS();
  }
  const result = schemas.householdFile.safeParse(raw);
  if (!result.success) throw new ConfigInvalid(source, z.prettifyError(result.error), result.error.issues.map(({ path, message }) => ({ path, message })));
  const household: Household = {
    daemon: result.data?.daemon ?? {},
    ...(result.data?.timezone ? {timezone: result.data.timezone} : {}),
    ...sectionsOf(result.data?.plugins),
    ...(result.data?.plugins ? { plugins: result.data.plugins } : {}),
    keys: Object.entries(result.data?.keys ?? {}).map(([keyName, { provider, value, note: said, houses, allowOverage }]) => ({ name: keyName, provider, value, ...(said === undefined ? {} : { note: said }), ...(houses === undefined ? {} : { houses }), ...(allowOverage ? { allowOverage } : {}) })),
    houses: Object.entries(result.data?.houses ?? {}).map(([houseName, value]) => ({
      name: houseName,
      ...(Object.keys(value.secrets).length ? { secrets: Object.entries(value.secrets).map(([name, { header, ...secret }]) => ({ name, ...secret, header: header ?? DEFAULT_SECRET_HEADER })) } : {}),
      ...(value.resources ? { resources: value.resources } : {}),
      ...(value.inboxes ? { inboxes: value.inboxes } : {}),
      ...(value.capabilities ? { capabilities: value.capabilities } : {}),
      ...(value.scouts ? { scouts: value.scouts } : {}),
      ...(value.scoutLimits ? { scoutLimits: value.scoutLimits } : {}),
      ...(value.scoutAgent ? { scoutAgent: value.scoutAgent } : {}),
      ...(value.features ? { features: value.features } : {}),
      ...(value.preview ? { preview: value.preview } : {}),
      ...(value.sideworkerProfiles ? { sideworkerProfiles: value.sideworkerProfiles } : {}),
      ...(Object.keys(value.volumes).length ? { volumes: Object.entries(value.volumes).map(([name, { path, access, bots, note: said }]) => ({ name, path, access, bots, ...(said === undefined ? {} : { note: said }) })) } : {}),
      network: { kind: "allowlist", allow: [...value.network.allow, ...value.network.granted] },
      pets: Object.entries(value.pets).map(([petName, { enabled, cpus, memoryMiB, environment, lifecycle, agent, model, reasoningEffort, mode, settings: own, key: keyName, title, emoji: mark, aliases, home }]) => ({
        name: petName,
        ...(cpus === undefined ? {} : { cpus }),
        ...(memoryMiB === undefined ? {} : { memoryMiB }),
        ...(enabled === undefined ? {} : { enabled }),
        ...((environment?.setup || environment?.onStart) ? { environment } : {}),
        ...(lifecycle === undefined ? {} : { lifecycle }),
        agent,
        ...(model === undefined ? {} : { model }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(mode === undefined ? {} : { mode }),
        ...(own === undefined || Object.keys(own).length === 0 ? {} : { settings: own }),
        ...(keyName === undefined ? {} : { key: keyName }),
        title,
        ...(mark === undefined ? {} : { emoji: mark }),
        ...(aliases.length > 0 ? { aliases } : {}),
        ...(home === undefined ? {} : { home }),
      })),
      people: { owners: value.people?.owners ?? [] },
      channels: value.channels.map(({ kind, name: shown, note: said, pets, default: first, ...own }, index) =>
        readChannel(kinds, ["houses", houseName, "channels", index], { kind, ...(shown === undefined ? {} : { name: shown }), ...(said === undefined ? {} : { note: said }), pets, ...(first === undefined ? {} : { default: first }) }, own)),
      ...sectionsOf(value.plugins),
    })),
  };
  return household;
}
