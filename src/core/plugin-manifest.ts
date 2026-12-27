import { z } from "zod";
import { HouseholdError } from "./errors";
import { shownName } from "./names";
import { formatOutboundEntry, OUTBOUND_MAX_HOSTS, parseOutboundEntry, type OutboundEntry } from "./outbound";
import { secretHost } from "./secrets";
import { OWNER_REQUEST_KINDS, PLUGIN_GRANTS, REGISTRY_GRANTS, type GrantNames, type OwnerRequestKind, type PluginGrant } from "./plugin";
import { settingZod } from "./plugin-settings";
import { GUEST_SKILLS_MAX, pluginSkillNameProblem } from "./skill-rules";
import { CORE_TAGS } from "./tags";
import { coreVariable, credentialOrEndpointName, HARNESS_ENV_NAME } from "./harness-env";
import { utilityProblem } from "./credential-source";
import { coreInboxKind, INBOX_KIND } from "./inbox-kinds";

/*
 * A plugin's manifest (`package.json` with a `household` field, p3-design.md §2), validated as untrusted input: a local
 * plugin's is whatever the folder holds. Pure: the bytes come from the staging copy (infra/plugin-sources.ts), the
 * reserved names from the host. Every refusal is a sentence the owner can act on, never a schema dump.
 */

/** The most a manifest may be. */
export const MANIFEST_MAX_BYTES = 64 * 1024;

/** A plugin's id: lower case, 3 to 40 characters, no two dashes in a row (its table prefix stays unambiguous). */
export const PLUGIN_ID = /^(?!.*--)[a-z][a-z0-9-]{1,38}[a-z0-9]$/;

/** The names of Household's own tags (`CORE_TAGS`, each without its `household-`). */
const CORE_TAG_NAMES: readonly string[] = CORE_TAGS.map((tag) => tag.replace(/^household-/, ""));

/**
 * Names no plugin may take, whatever else is reserved at run time (the features registry, core tools' prefixes). Among
 * them the name of each of Household's own tags (`CORE_TAGS`): a plugin's context tag is `household-<id>`, so one named
 * `task` would render as a scheduled task firing. The one exception is a tag that was a feature's before it was a
 * plugin, granted to that id by Household's registry (`ManifestContext.legacyTag`: memory's `household-memory`, which
 * stays in `CORE_TAGS`).
 */
export const RESERVED_PLUGIN_IDS: readonly string[] = ["core", "household", "house", "web", "plugins", "plugin-host", "constructor", "prototype", ...CORE_TAG_NAMES];
/** The reserved ids that are no tag's name: never anyone's, a legacy grant or not. */
const RESERVED_NAMES = new Set(RESERVED_PLUGIN_IDS.filter((id) => !CORE_TAG_NAMES.includes(id)));

/** The most programs a plugin declares (`household.processes`, p5-design.md §3.8, n7). */
export const PROCESS_IDS_MAX = 4;
/** The most a declared script may be: it is read whole, once, and written into each run's folder. */
export const SCRIPT_MAX_BYTES = 512 * 1024;
/** The interpreters a program may run on: a closed list. */
export const PROCESS_RUNNERS = ["python3"] as const;
/** How many runs of one program may go at once: unless it says, and at most. */
export const PROCESS_CONCURRENCY_DEFAULT = 2;
export const PROCESS_CONCURRENCY_MAX = 4;
/** A program's id: lower case, a letter first, at most 30 characters. */
const PROCESS_ID = /^[a-z][a-z0-9-]{0,29}$/;

/** Fields a later Household reads: refused here, so no plugin believes it got them. */
const FUTURE_FIELDS = ["hosts", "mounts", "env"] as const;

/** Printable text on one line, capped: what the admin and the CLI show of a manifest. */
const text = (max: number) => z.string().trim().min(1).max(max).refine((value) => !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value), "must be printable text on one line");

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** A strict semantic version, as parts; undefined when it is not one. */
export function parseVersion(version: string): { major: number; minor: number; patch: number; pre?: string } | undefined {
  const match = SEMVER.exec(version);
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), ...(match[4] ? { pre: match[4] } : {}) };
}

type Version = NonNullable<ReturnType<typeof parseVersion>>;

/** -1, 0 or 1 as `a` is before, the same as, or after `b` (a pre-release before its release). */
export function compareVersions(a: Version, b: Version): number {
  for (const key of ["major", "minor", "patch"] as const) if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  if (a.pre === b.pre) return 0;
  if (a.pre === undefined) return 1;
  if (b.pre === undefined) return -1;
  return a.pre < b.pre ? -1 : 1;
}

type Comparator = { op: "<" | "<=" | ">" | ">=" | "="; version: Version };

/** A range's comparators (`>=0.21.0 <0.22.0`, `^0.21.0`, `~0.21.1`, `0.21.3`), all of which must hold; undefined when it is no such range. */
function comparators(range: string): Comparator[] | undefined {
  const parts = range.trim().split(/\s+/);
  if (parts.length === 0 || parts.length > 4 || range.includes("||")) return undefined;
  const out: Comparator[] = [];
  for (const part of parts) {
    const match = /^(<=|>=|<|>|=|\^|~)?(.+)$/.exec(part);
    const version = match && parseVersion(match[2]!);
    if (!match || !version) return undefined;
    const op = match[1] ?? "=";
    if (op === "^") {
      const upper = version.major > 0 ? { major: version.major + 1, minor: 0, patch: 0 } : version.minor > 0 ? { major: 0, minor: version.minor + 1, patch: 0 } : { major: 0, minor: 0, patch: version.patch + 1 };
      out.push({ op: ">=", version }, { op: "<", version: upper });
    } else if (op === "~") {
      out.push({ op: ">=", version }, { op: "<", version: { major: version.major, minor: version.minor + 1, patch: 0 } });
    } else out.push({ op: op as Comparator["op"], version });
  }
  return out;
}

/** Whether `version` is in `range` (see `comparators`); false for a range that is not one. */
export function satisfies(version: string, range: string): boolean {
  const parsed = parseVersion(version);
  const list = comparators(range);
  if (!parsed || !list) return false;
  return list.every(({ op, version: bound }) => {
    const order = compareVersions(parsed, bound);
    return op === "<" ? order < 0 : op === "<=" ? order <= 0 : op === ">" ? order > 0 : op === ">=" ? order >= 0 : order === 0;
  });
}

/** Whether every version `range` allows has one major and minor version (what an unstable member needs: channel tools). */
export function withinOneMinor(range: string): boolean {
  const list = comparators(range);
  if (!list) return false;
  const exact = list.find(({ op }) => op === "=");
  if (exact) return true;
  const lower = list.filter(({ op }) => op === ">=" || op === ">").map(({ version }) => version).sort(compareVersions).at(-1);
  const upper = list.filter(({ op }) => op === "<" || op === "<=").sort((a, b) => compareVersions(a.version, b.version))[0];
  if (!lower || !upper) return false;
  // Below `<major.(minor+1).0` (or the same minor's `.0`), or at most a version of the same minor.
  if (upper.op === "<" && upper.version.patch === 0 && upper.version.pre === undefined) {
    return upper.version.major === lower.major && (upper.version.minor === lower.minor + 1 || upper.version.minor === lower.minor);
  }
  return upper.version.major === lower.major && upper.version.minor === lower.minor;
}

/** The settings a plugin declares (§2): a JSON-Schema subset, flat, no secrets. */
const settingSchema = z.strictObject({
  type: z.enum(["string", "integer", "boolean"]),
  title: text(80).optional(),
  description: text(400).optional(),
  default: z.union([z.string().max(1000), z.number().int(), z.boolean()]).optional(),
  enum: z.array(z.string().max(200)).min(1).max(50).optional(),
  minimum: z.number().int().optional(),
  maximum: z.number().int().optional(),
  maxLength: z.number().int().min(1).max(10_000).optional(),
}).superRefine((setting, ctx) => {
  if (setting.enum && setting.type !== "string") ctx.addIssue({ code: "custom", message: "enum is for string settings" });
  if ((setting.minimum !== undefined || setting.maximum !== undefined) && setting.type !== "integer") ctx.addIssue({ code: "custom", message: "minimum and maximum are for integer settings" });
  if (setting.maxLength !== undefined && setting.type !== "string") ctx.addIssue({ code: "custom", message: "maxLength is for string settings" });
  if (setting.default !== undefined && !settingZod(setting).safeParse(setting.default).success) ctx.addIssue({ code: "custom", message: "its default is not one of its values" });
});
export type PluginSetting = z.infer<typeof settingSchema>;

const SETTING_NAME = /^[a-z][a-zA-Z0-9]{0,39}$/;
/** Names every object already has (`constructor`, `toString`, `valueOf`, …): a setting of such a name would read the inherited one. */
const OBJECT_MEMBERS: readonly string[] = Object.getOwnPropertyNames(Object.prototype);
/**
 * Whether a setting's name or title says it holds a secret (settings are plain text in household.yaml and shown, so
 * none may): read lower-case with spaces, dashes and underscores gone, so `api_key`, "API key" and `apiKey` read the
 * same. A count of tokens (`maxTokens`, "tokens per reply", `tokenLimit`) is no secret; a name ending in one token
 * (`token`, `githubToken`, "Bot token") is.
 */
const SECRET_WORDS = /password|passwd|passphrase|secret|credential|apikey|accesstoken|authtoken|bearer|privatekey/;
const soundsSecret = (words: string): boolean => {
  const plain = words.toLowerCase().replace(/[\s_-]+/g, "");
  // Ending in one token (`token`, `githubToken`, "Bot token"): a secret; in tokens (`maxTokens`): a count.
  return plain.endsWith("token") || SECRET_WORDS.test(plain);
};
const settingsSchema = z.strictObject({
  type: z.literal("object"),
  properties: z.record(z.string().regex(SETTING_NAME, "a setting's name is letters and digits, starting with a lower-case letter"), settingSchema).refine((properties) => Object.keys(properties).length <= 50, "at most 50 settings"),
  required: z.array(z.string()).max(50).optional(),
});

const NAME = /^[a-z][a-z0-9-]{0,62}$/;
/** A connector's kind (`provides.connectors`): its tools are named after it (`household_connectors_<kind>_…`). */
export const CONNECTOR_KIND = /^[a-z][a-z0-9]{1,30}$/;
/**
 * Kinds no connector may be, whoever claims them (D15): tool names are built from kinds, and core's own tools
 * `household_connectors_write_status` and `…_cancel_write` would read as theirs.
 */
export const NEVER_CONNECTOR_KINDS: readonly string[] = ["write", "cancel"];
/** A credential source's id (`provides.credentialSources`): as a plugin's id. */
const SOURCE_ID = /^(?!.*--)[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
/** A harness's name (`provides.harnesses`): what the config's `agent` fields and agent records name it by. */
export const HARNESS_NAME = /^[a-z][a-z0-9-]{2,40}$/;
/** A key provider a harness takes (`provides.harnesses[].providers`): what household.yaml's `keys.<k>.provider` says. */
export const PROVIDER_NAME = /^[a-z][a-z0-9-]{1,30}$/;
/** The most harnesses one plugin provides, wire hosts one harness names, shared image files, and reserved prefixes. */
export const HARNESSES_MAX = 4;
export const HARNESS_WIRE_MAX = 16;
const IMAGE_SHARED_MAX = 8;
const RESERVED_ENV_MAX = 8;
/** The most variables a harness's driver may set (`provides.harnesses[].envNames`), and paths in one of its `files` lists. */
export const HARNESS_ENV_NAMES_MAX = 64;
const HARNESS_FILES_LIST_MAX = 8;
/** A prefix of environment variable names a harness keeps for itself (`ANTHROPIC_`): upper case, ending in `_`. */
const RESERVED_ENV_PREFIX = /^[A-Z][A-Z0-9]{1,30}(?:_[A-Z0-9]+)*_$/;
/** Prefixes that are Household's already, or every TLS setting's: no harness keeps them (core/secrets.ts reserves them anyway). */
const CORE_ENV_PREFIXES: readonly string[] = ["HOUSEHOLD_", "SSL_CERT_"];
/** An image by its digest: `<registry>/<name>@sha256:<64 hex>`. */
const IMAGE_REF = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/;
const harnessSchema = z.strictObject({
  name: z.string().regex(HARNESS_NAME, "a harness's name is 3 to 41 lower-case letters, digits and dashes, starting with a letter"),
  providers: z.array(z.string().regex(PROVIDER_NAME, "a provider is 2 to 31 lower-case letters, digits and dashes, starting with a letter")).min(1).max(8),
  wire: z.array(z.string().max(300)).min(1).max(HARNESS_WIRE_MAX, `at most ${HARNESS_WIRE_MAX} hosts`),
  // A folder of the plugin's (`context`, with the files its daemon shares, `shared`), or an image by its digest (`ref`).
  image: z.strictObject({ context: z.string().max(200).optional(), shared: z.array(z.string().max(200)).max(IMAGE_SHARED_MAX, `at most ${IMAGE_SHARED_MAX} shared files`).optional(), ref: z.string().max(400).optional() }).optional(),
  reservedEnv: z.array(z.string().max(40)).max(RESERVED_ENV_MAX).optional(),
  // The account's connectors (a sign-in's claude.ai connectors, say): the setting by which an owner turns them on for a
  // bot, and the hosts of its `wire` only they reach. Core places a key's value there only for a bot that turned that
  // setting on, never for a scout, whatever its driver says.
  accountConnectors: z.strictObject({ setting: z.string().max(40), hosts: z.array(z.string().max(300)).max(HARNESS_WIRE_MAX, `at most ${HARNESS_WIRE_MAX} hosts`), env: z.string().max(64).optional() }).optional(),
  // How a typed key is told to be one of its bots' placeholders, read with the plugin on or off: its key kinds' fixed
  // placeholders, and the fixed end of a placeholder its sign-ins make per account.
  placeholders: z.strictObject({ values: z.array(z.string().max(512)).max(16, "at most 16 placeholders").optional(), suffix: z.string().max(200).optional(), segments: z.number().optional() }).optional(),
  // Every variable its driver's `env()` may set, and where it keeps its files in the guest (p6-design.md A.2.1): read
  // with the plugin on or off, by what runs no code of it.
  envNames: z.array(z.string().max(64)).max(HARNESS_ENV_NAMES_MAX, `at most ${HARNESS_ENV_NAMES_MAX} variables`).optional(),
  files: z.strictObject({
    skills: z.string().max(200).optional(), workspaceSkills: z.string().max(200).optional(), instructions: z.string().max(200).optional(), session: z.string().max(200).optional(),
    instructionOverrides: z.array(z.string().max(200)).max(HARNESS_FILES_LIST_MAX, `at most ${HARNESS_FILES_LIST_MAX} paths`).optional(),
    formerInstructions: z.array(z.string().max(200)).max(HARNESS_FILES_LIST_MAX, `at most ${HARNESS_FILES_LIST_MAX} paths`).optional(),
  }).optional(),
});
/**
 * Where a harness keeps its files in the guest (`provides.harnesses[].files`): user skills relative to its home, project
 * skills and instructions relative to its working directory (`~/work`), its resume pointer relative to its home.
 */
export interface HarnessFiles {
  skills?: string;
  workspaceSkills?: string;
  instructions?: string;
  instructionOverrides?: string[];
  formerInstructions?: string[];
  session?: string;
}
/** A harness its manifest provides (`provides.harnesses`), checked and canonical. */
export interface ManifestHarness {
  name: string;
  providers: string[];
  /** Exact hosts, canonical (`host`, `host:port` when not 443). */
  wire: string[];
  /** None: a local plugin in place of a bundled one, on that one's image. */
  image?: { context: string; shared?: string[] } | { ref: string };
  reservedEnv?: string[];
  /**
   * The account's connectors: the setting that turns them on for a bot, and the hosts of `wire` (canonical, sorted)
   * that only they reach. None: it has none, and no setting of it turns any on.
   */
  accountConnectors?: {
    setting: string; hosts: string[];
    /**
     * The variable that tells its guest whether they are on: core's to set ("true" only for a bot that turned the setting
     * on, on a key whose account brings its connectors, never a scout; else "false"), never its driver's (not among
     * `envNames`, so a driver that sets it is refused).
     */
    env?: string;
  };
  /**
   * How a typed key is told to be one of its bots' placeholders, with the plugin on or off (`typedKeyProblem`): `values`,
   * every fixed placeholder of its key kinds among them (each holding `household`); `suffix`, the fixed end of every
   * placeholder its source uses make per account (8 to 128 printable characters, no space), and `segments`, how many
   * dot-separated parts such a placeholder has (2 to 16; with a suffix only). An override keeps the bundled one's.
   */
  placeholders?: { values: string[]; suffix?: string; segments?: number };
  /** Every variable its driver sets (its `env()` is held to it, at activation and at every launch). */
  envNames: string[];
  files: HarnessFiles;
}
/** The grants no harness plugin may have (p6-design.md §2.1): it talks to its provider only from inside the VM, through the gateway. */
export const HARNESS_REFUSED_GRANTS: readonly PluginGrant[] = ["bot-tools", "connector", "messenger", "outbound", "listen"];
const providesSchema = z.strictObject({
  channelKinds: z.array(z.string().regex(NAME)).max(20).optional(),
  platforms: z.array(z.string().regex(NAME)).max(10).optional(),
  switch: z.strictObject({ label: text(60), description: text(400), default: z.boolean() }).optional(),
  contextTag: z.string().regex(/^household-[a-z][a-z0-9-]*$/).optional(),
  botData: z.boolean().optional(),
  features: z.array(z.string().regex(/^[a-z][a-zA-Z0-9]{0,39}$/)).max(10).optional(),
  connectors: z.array(z.string().regex(CONNECTOR_KIND, "a connector's kind is 2 to 31 lower-case letters and digits, starting with a letter")).max(10).optional(),
  credentialSources: z.array(z.strictObject({
    id: z.string().regex(SOURCE_ID, "a credential source's id is 3 to 40 lower-case letters, digits and single dashes"),
    hosts: z.array(z.string().max(300)).min(1).max(32),
    // Its sign-in VMs (p6-design.md §4.4): a bundled harness's locked image, its user's home, the hosts they reach
    // (tunnelled, never intercepted), what they are told beside core's. Household's own plugins only (Q1); it makes the
    // source one whose values fill keys.
    utility: z.strictObject({
      image: z.strictObject({ harness: z.string().regex(HARNESS_NAME, "a sign-in VM's image names a harness (utility.image.harness)") }),
      home: z.string().max(200),
      hosts: z.array(z.string().max(300)).min(1).max(16),
      env: z.record(z.string().max(100), z.string().max(4096)).optional(),
    }).optional(),
  })).max(10).optional(),
  harnesses: z.array(harnessSchema).max(HARNESSES_MAX, `at most ${HARNESSES_MAX} harnesses`).optional(),
  /** The inbox source kinds it provides (grant `inbox-source`, p5-design.md §3.7 b): each described in `describe`. */
  inboxSources: z.array(z.string().regex(INBOX_KIND, "an inbox source's kind is 3 to 32 lower-case letters, digits and dashes, starting with a letter")).max(10).optional(),
});

const backupSchema = z.union([
  z.strictObject({ kind: z.literal("database") }),
  z.strictObject({ kind: z.literal("excluded"), label: text(60), why: text(400) }),
]);

const householdSchema = z.strictObject({
  id: z.string(),
  label: text(60),
  description: text(400),
  defaultEnabled: z.boolean().optional(),
  entry: z.strictObject({ daemon: z.string().max(200) }),
  grants: z.array(z.enum(PLUGIN_GRANTS)).max(PLUGIN_GRANTS.length),
  provides: providesSchema.optional(),
  settings: settingsSchema.optional(),
  // The hosts its own traffic goes to (grant `outbound`, `ctx.net`): each checked and made canonical below.
  outbound: z.strictObject({ hosts: z.array(z.string().max(300)).min(1).max(OUTBOUND_MAX_HOSTS, `at most ${OUTBOUND_MAX_HOSTS} hosts`) }).optional(),
  // How its accounts are connected (grant `connector` or `credential-source`): the hosts the owner's browser is sent to,
  // and the exact pages a pasted sign-in comes back from. Never fetched by the daemon; shown to the owner.
  connect: z.strictObject({ browserHosts: z.array(z.string().max(300)).max(8).optional(), pasteRedirects: z.array(z.string().max(500)).max(4).optional() }).optional(),
  // The daemon's environment variables it may read (`ctx.hostEnv`): its own (`HOUSEHOLD_P_<ID>__…`) or legacy-granted.
  hostEnv: z.array(z.string().max(120)).max(32).optional(),
  // What it asks the owner's approval for (grant `owner-requests`): kinds core carries out, each the registry's for its id.
  ownerRequests: z.array(z.enum(OWNER_REQUEST_KINDS)).max(OWNER_REQUEST_KINDS.length).optional(),
  // `keeps`: what it keeps, in the owner's words, as "<keeps> is kept" reads ("the bots' memory"): said while it is off.
  // `holdsSecrets`: its data holds secret material (a GitHub App's private keys, p4-design.md §7.5): a backup says so.
  data: z.strictObject({ tables: z.array(z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/)).max(50).optional(), backup: backupSchema.optional(), keeps: text(80).optional(), holdsSecrets: z.boolean().optional() }).optional(),
  // What it gives bots' VMs (grant `guest-skills`): its skills' folders, which core copies into its own (p5-design.md §3.1).
  guest: z.strictObject({ skills: z.array(z.string().max(200)).min(1).max(GUEST_SKILLS_MAX, `at most ${GUEST_SKILLS_MAX} skills`) }).optional(),
  // The programs it runs (grant `process`, `ctx.process`): each an interpreter of a closed list and a script of its own.
  processes: z.array(z.strictObject({
    id: z.string().max(40),
    run: z.enum(PROCESS_RUNNERS),
    script: z.string().max(200),
    concurrency: z.number().int().min(1).max(PROCESS_CONCURRENCY_MAX).optional(),
  })).min(1).max(PROCESS_IDS_MAX, `at most ${PROCESS_IDS_MAX} programs`).optional(),
});

/** The keys a plugin's package.json may have (H2): no `imports`, `exports`, `main`, dependencies or scripts. */
export const MANIFEST_KEYS = ["name", "version", "engines", "household", "private", "license", "description", "type"] as const;

const packageSchema = z.strictObject({
  name: z.string().regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{0,213}$/, "is not a package name"),
  version: z.string().refine((value) => parseVersion(value) !== undefined, "is not a semantic version (1.2.3)"),
  type: z.literal("module", { error: 'must be "module"' }),
  private: z.boolean().optional(),
  license: text(100).optional(),
  description: text(400).optional(),
  // Required of a local plugin (`validateManifest`); a bundled one is this Household's own code, with no range to check.
  engines: z.strictObject({ household: z.string().max(100) }, { error: "must say which Household it runs on (engines.household)" }).optional(),
  household: householdSchema,
});

export type PluginProvides = Omit<z.infer<typeof providesSchema>, "harnesses"> & { harnesses?: ManifestHarness[] };

/** A manifest that passed (`validateManifest`). */
export interface PluginManifest {
  name: string;
  version: string;
  /** The Household versions it is made for: a local plugin's (always given); none for a bundled one (it ships with Household). */
  engines?: { household: string };
  id: string;
  label: string;
  description: string;
  defaultEnabled: boolean;
  entry: { daemon: string };
  grants: PluginGrant[];
  provides: PluginProvides;
  settings?: z.infer<typeof settingsSchema>;
  data?: z.infer<typeof householdSchema>["data"];
  /** The hosts its own traffic may go to (`household.outbound.hosts`), canonical; with the grant `outbound` only. */
  outbound?: OutboundEntry[];
  /** How its accounts are connected (`household.connect`): canonical browser hosts, exact paste pages. */
  connect?: { browserHosts: string[]; pasteRedirects: string[] };
  /** The daemon's environment variables it may read (`household.hostEnv`). */
  hostEnv?: string[];
  /** The skills it gives bots (`household.guest.skills`, grant `guest-skills`): each by its name (its folder's) and its folder (`./…`). */
  guest?: { skills: GuestSkill[] };
  /** What it asks the owner's approval for (`household.ownerRequests`); with the registry's grant `owner-requests` only. */
  ownerRequests?: OwnerRequestKind[];
  /** The programs it runs (`household.processes`, grant `process`): each with its concurrency (the default filled in). */
  processes?: ManifestProcess[];
  /**
   * It may use what is not frozen yet: a messenger whose channels offer tools for bots (`Channel.tools`, @unstable), which
   * are taken only from a plugin made for one minor version (its `engines` range within it; a bundled one always).
   */
  unstable: boolean;
}

/** A program a plugin runs (`household.processes`): its id, its interpreter, its script (`./driver.py`), how many at once. */
export interface ManifestProcess {
  id: string;
  run: (typeof PROCESS_RUNNERS)[number];
  script: string;
  concurrency: number;
}

/** A skill a plugin gives bots: its name (its folder's last part) and its folder, relative to the plugin's (`./skills/household-notes`). */
export interface GuestSkill {
  name: string;
  path: string;
}

/** What a manifest is checked against: this Household, and the names taken. */
export interface ManifestContext {
  /** This Household's version (package.json). */
  version: string;
  /** Ids no plugin may take now: the core's and the run time's (core tools' prefixes; features, unless `featureNames` says them). */
  reservedIds: ReadonlySet<string>;
  /**
   * The features registry's names: no plugin's id, but for the id the registry grants that name to (`legacyFeatures`:
   * `preview` for the plugin `preview`), which a core tool's prefix (`reservedIds`) may still keep reserved.
   */
  featureNames?: ReadonlySet<string>;
  /** Bundled: `defaultEnabled` is honoured (a local plugin starts off whatever it says). */
  bundled: boolean;
  /** Table names this id keeps from before it was a plugin (`LEGACY_GRANTS`). */
  legacyTables?: readonly string[];
  /** Feature names this id keeps from before it was a plugin. */
  legacyFeatures?: readonly string[];
  /** The one of Household's own context tags this id keeps from before it was a plugin (`household-<id>`): its id may be that tag's name. */
  legacyTag?: string;
  /** The daemon's environment variables this id reads from before it was a plugin (`HOUSEHOLD_GOOGLE_CLIENT_ID`). */
  legacyEnv?: readonly string[];
  /** A local plugin added in place of a bundled one of its id (`--override`): it may be a harness, on that one's image. */
  override?: boolean;
  /** The skill names this id keeps from before it was a plugin (cron's `household-schedule`): its skills may be named so. */
  legacySkills?: readonly string[];
  /**
   * The registry grants this id has (`REGISTRY_GRANTS`, `LegacyGrant.grants`): given only to the bundled plugin of the id
   * or a local one added over it with `--override`. A manifest asking for any other is refused.
   */
  legacyGrants?: readonly PluginGrant[];
  /** The message origins this id owns (`LegacyGrant.origins`: `cron`, `inbox`), which `bot-turns` and `inbox-delivery` need. */
  legacyOrigins?: readonly string[];
  /** The owner-request kinds this id may ask for (`LegacyGrant.ownerRequests`): its `household.ownerRequests` is a subset. */
  legacyOwnerRequests?: readonly OwnerRequestKind[];
  /** The switch kept from before that gates this id's tools (`LegacyGrant.toolSwitch`): it then has no switch of its own. */
  legacyToolSwitch?: string;
}

/** The start of every environment variable of `id`'s own (`household.hostEnv`): its id upper-cased, dashes as underscores, then two. */
export const ownEnvPrefix = (id: string) => `HOUSEHOLD_P_${id.toUpperCase().replaceAll("-", "_")}__`;

/** Why `text` cannot be a page a pasted sign-in comes back from: an exact https URL, no user, query or fragment. */
function pasteRedirectProblem(text: string): string | undefined {
  let url: URL;
  try { url = new URL(text); } catch { return "is not a URL"; }
  if (url.protocol !== "https:") return "must be an https URL";
  if (url.username || url.password || url.search || url.hash || text.includes("#") || text.includes("?")) return "must be an exact page: no user, query or fragment";
  if (url.href !== text) return `must be written as it is read (${JSON.stringify(url.href.slice(0, 80))})`;
  return undefined;
}

/** Why `path` is no relative path inside the plugin's folder (`./image`, `models.ts`), or undefined. */
function relativeProblem(path: string, dotSlash: boolean): string | undefined {
  if (dotSlash && !path.startsWith("./")) return "must start with ./ (a folder of the plugin's)";
  const rest = dotSlash ? path.slice(2) : path;
  if (!rest || rest.startsWith("/") || path.includes("\\") || rest.split("/").some((part) => part === ".." || part === "." || part === "")) return "must stay inside the plugin's folder (no .., no absolute path)";
  if (/[^A-Za-z0-9._/-]/.test(rest)) return "may hold only letters, digits, ., _, - and /";
  return undefined;
}

/**
 * Its harnesses (`provides.harnesses`), checked: names once each, wire hosts exact and canonical, the image a bundled
 * plugin builds from its folder (`image.context`, with the files the daemon shares with its guest, `image.shared`), a
 * digest never a tag, reserved prefixes of its own. Only a bundled plugin, or a local one in place of one (`--override`,
 * which runs on the bundled one's image and so declares none), is a harness in this Household (p6-design.md §3.4).
 */
function harnessesOf(list: readonly z.infer<typeof harnessSchema>[], context: ManifestContext): ManifestHarness[] {
  const names = new Set<string>();
  return list.map((harness, index) => {
    const at = `provides.harnesses[${index}]`;
    if (names.has(harness.name)) throw new ManifestError(`it names the harness ${harness.name} twice`);
    names.add(harness.name);
    if (new Set(harness.providers).size !== harness.providers.length) throw new ManifestError(`${at}.providers names a provider twice`);
    const wire = [...new Set(harness.wire.map((text) => {
      const entry = parseOutboundEntry(text, { wildcards: false });
      if ("refused" in entry) throw new ManifestError(entry.refused.replace("household.outbound.hosts", `${at}.wire`));
      return formatOutboundEntry(entry);
    }))];
    const given = harness.image;
    if (given && (given.ref === undefined) === (given.context === undefined)) throw new ManifestError(`${at}.image names either its folder (context) or an image by its digest (ref)`);
    if (given?.ref !== undefined && given.shared !== undefined) throw new ManifestError(`${at}.image.shared is for an image built from the plugin's folder (context)`);
    const image: ManifestHarness["image"] = given === undefined ? undefined : given.ref !== undefined ? { ref: given.ref } : { context: given.context!, ...(given.shared ? { shared: given.shared } : {}) };
    if (image && "ref" in image) {
      if (!IMAGE_REF.test(image.ref)) {
        throw new ManifestError(/@sha256:/.test(image.ref) ? `${at}.image.ref is not an image by its digest (<registry>/<name>@sha256:<64 hex digits>)` : `${at}.image.ref names a tag, which can be moved: name the image by its digest (<registry>/<name>@sha256:…)`);
      }
      throw new ManifestError(`${at}.image.ref: a harness of a plugin that ships with Household builds its image from its folder (image.context), and other plugins' images wait for a later Household`);
    }
    if (image && "context" in image) {
      if (!context.bundled) throw new ManifestError(`${at}.image: a plugin in place of Household's own runs on that one's image, and declares none`);
      const problem = relativeProblem(image.context, true);
      if (problem) throw new ManifestError(`${at}.image.context ${problem}`);
      for (const file of image.shared ?? []) {
        const sharedProblem = relativeProblem(file, false) ?? (/\.(ts|js|mjs)$/.test(file) ? undefined : "must be a .ts, .js or .mjs file");
        if (sharedProblem) throw new ManifestError(`${at}.image.shared: ${JSON.stringify(file.slice(0, 80))} ${sharedProblem}`);
      }
      if (new Set(image.shared ?? []).size !== (image.shared ?? []).length) throw new ManifestError(`${at}.image.shared names a file twice`);
    }
    if (!image && context.bundled) throw new ManifestError(`${at}.image: a harness of a plugin that ships with Household builds its image from its folder (image.context)`);
    for (const prefix of harness.reservedEnv ?? []) {
      if (!RESERVED_ENV_PREFIX.test(prefix) || prefix.length < 4) throw new ManifestError(`${at}.reservedEnv: ${JSON.stringify(prefix.slice(0, 40))} is not a prefix of variable names (upper-case letters, digits and _, ending in _, at least 4 characters)`);
      if (CORE_ENV_PREFIXES.some((core) => prefix.startsWith(core) || core.startsWith(prefix))) throw new ManifestError(`${at}.reservedEnv: ${prefix} is Household's own`);
    }
    let accountConnectors: ManifestHarness["accountConnectors"];
    if (harness.accountConnectors) {
      const { setting, hosts } = harness.accountConnectors;
      if (!/^[a-z][a-zA-Z0-9]{0,39}$/.test(setting)) throw new ManifestError(`${at}.accountConnectors.setting is a setting's key (letters and digits, starting with a lower-case letter)`);
      const canonical = [...new Set(hosts.map((text) => {
        const entry = parseOutboundEntry(text, { wildcards: false });
        if ("refused" in entry) throw new ManifestError(entry.refused.replace("household.outbound.hosts", `${at}.accountConnectors.hosts`));
        return formatOutboundEntry(entry);
      }))].sort();
      const stray = canonical.find((host) => !wire.includes(host));
      if (stray) throw new ManifestError(`${at}.accountConnectors.hosts names ${stray}, which is not among its hosts (provides.harnesses[].wire)`);
      const env = harness.accountConnectors.env;
      if (env !== undefined) {
        if (!HARNESS_ENV_NAME.test(env) || coreVariable(env) || credentialOrEndpointName(env)) throw new ManifestError(`${at}.accountConnectors.env is a variable's name, none of Household's own, reading as no key, token or address`);
        if (!env.startsWith("HOUSEHOLD_") && !(harness.reservedEnv ?? []).some((prefix) => env.startsWith(prefix))) throw new ManifestError(`${at}.accountConnectors.env starts with none of its reservedEnv prefixes nor HOUSEHOLD_: a workspace secret could take that name`);
        if ((harness.envNames ?? []).includes(env)) throw new ManifestError(`${at}.accountConnectors.env is among its envNames: whether the account's connectors are on is Household's to say, never its driver's`);
      }
      accountConnectors = { setting, hosts: canonical, ...(env === undefined ? {} : { env }) };
    }
    let placeholders: ManifestHarness["placeholders"];
    if (harness.placeholders) {
      const values = [...new Set(harness.placeholders.values ?? [])];
      const bad = values.find((value) => !/^[\x21-\x7e]{1,512}$/.test(value) || !/household/i.test(value));
      if (bad !== undefined) throw new ManifestError(`${at}.placeholders.values: ${JSON.stringify(bad.slice(0, 60))} is no placeholder (printable, no space, holding the word household)`);
      const suffix = harness.placeholders.suffix;
      if (suffix !== undefined && !/^[\x21-\x7e]{8,128}$/.test(suffix)) throw new ManifestError(`${at}.placeholders.suffix is 8 to 128 printable characters, no space`);
      const segments = harness.placeholders.segments;
      if (segments !== undefined && (!Number.isInteger(segments) || segments < 2 || segments > 16 || suffix === undefined)) throw new ManifestError(`${at}.placeholders.segments is a whole number from 2 to 16, beside a suffix`);
      placeholders = { values, ...(suffix === undefined ? {} : { suffix }), ...(segments === undefined ? {} : { segments }) };
    }
    const envNames = [...new Set(harness.envNames ?? [])];
    for (const name of envNames) {
      if (!HARNESS_ENV_NAME.test(name)) throw new ManifestError(`${at}.envNames: ${JSON.stringify(name.slice(0, 64))} is not a variable's name (letters, digits and _, not starting with a digit)`);
      if (coreVariable(name)) throw new ManifestError(`${at}.envNames: ${name} is one Household sets itself (or one that steers its bots' traffic)`);
      if (credentialOrEndpointName(name)) throw new ManifestError(`${at}.envNames: ${name} reads as a key, a token or where requests go, which a harness never sets`);
    }
    return { name: harness.name, providers: [...harness.providers], wire, ...(image ? { image: "context" in image ? { context: image.context, ...(image.shared ? { shared: [...image.shared] } : {}) } : image } : {}), ...(harness.reservedEnv ? { reservedEnv: [...new Set(harness.reservedEnv)] } : {}), ...(accountConnectors ? { accountConnectors } : {}), ...(placeholders ? { placeholders } : {}), envNames, files: harnessFilesOf(harness.files ?? {}, `${at}.files`) };
  });
}

/** A path in the guest as a harness names one: relative, and staying inside (no `.`, `..` or empty part). */
const GUEST_PATH = /^[A-Za-z0-9._@-][A-Za-z0-9._@/-]*$/;
const guestPath = (path: string) => path.length > 0 && path.length <= 200 && GUEST_PATH.test(path) && !path.split("/").some((part) => part === ".." || part === "." || part === "");

/**
 * A harness's `files`, checked (p6-design.md A.2.1): each a relative path that stays inside, lists of at most 8. Guest
 * skills setup moves aside what is at a skills path and links it to the workspace's shared skills, in every bot of every
 * harness, so no skills path is the home itself, under the working directory (`work`) or under Household's own folder
 * (`.household`).
 */
function harnessFilesOf(files: NonNullable<z.infer<typeof harnessSchema>["files"]>, at: string): HarnessFiles {
  for (const key of ["skills", "workspaceSkills", "instructions", "session"] as const) {
    const path = files[key];
    if (path === undefined) continue;
    if (!guestPath(path)) throw new ManifestError(`${at}.${key} is a relative path that stays inside (no ., .. or empty part)`);
    const first = path.split("/")[0];
    if (key === "skills" && first === "work") throw new ManifestError(`${at}.skills is under work, the working directory: a user skills folder is in the home, beside it`);
    if ((key === "skills" || key === "workspaceSkills") && first === ".household") throw new ManifestError(`${at}.${key} is under .household, Household's own folder`);
  }
  for (const key of ["instructionOverrides", "formerInstructions"] as const) {
    if (files[key] !== undefined && !files[key].every(guestPath)) throw new ManifestError(`${at}.${key} is a list of relative paths that stay inside (no ., .. or empty part)`);
  }
  return {
    ...(files.skills === undefined ? {} : { skills: files.skills }), ...(files.workspaceSkills === undefined ? {} : { workspaceSkills: files.workspaceSkills }),
    ...(files.instructions === undefined ? {} : { instructions: files.instructions }),
    ...(files.instructionOverrides === undefined ? {} : { instructionOverrides: [...files.instructionOverrides] }),
    ...(files.formerInstructions === undefined ? {} : { formerInstructions: [...files.formerInstructions] }),
    ...(files.session === undefined ? {} : { session: files.session }),
  };
}

/** `provides` as parsed, without its harnesses (they are kept as `harnessesOf` made them canonical). */
const withoutHarnesses = ({ harnesses: _given, ...rest }: z.infer<typeof providesSchema>) => rest;

/** A manifest refused: the plugin's own failure, said in a sentence. */
export class ManifestError extends HouseholdError {}

/** The JSON of a package.json, read whole: at most `MANIFEST_MAX_BYTES`, an object. */
export function parseManifestText(text: string): unknown {
  if (new TextEncoder().encode(text).length > MANIFEST_MAX_BYTES) throw new ManifestError(`its package.json is larger than ${MANIFEST_MAX_BYTES / 1024} KiB`);
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new ManifestError("its package.json is not JSON"); }
  return value;
}

/** A refusal's words from zod's first issue: where, then what. */
function issueWords(error: z.ZodError): string {
  const issue = error.issues[0]!;
  const where = issue.path.map(String).join(".");
  if (issue.code === "unrecognized_keys") return `${where ? `${where}: ` : ""}${issue.keys.map((key) => JSON.stringify(key.slice(0, 40))).join(", ")} ${issue.keys.length === 1 ? "is" : "are"} not allowed in a plugin's package.json`;
  return `${where || "package.json"}: ${issue.message}`;
}

/** Whether `entry` is a relative path inside the folder to a daemon source file: `./daemon.ts`, never `..` or absolute. */
export function entryProblem(entry: string): string | undefined {
  if (!entry.startsWith("./")) return "entry.daemon must start with ./ (a file in the plugin's folder)";
  if (entry.split("/").some((part) => part === ".." || part === "") || entry.includes("\\")) return "entry.daemon must stay inside the plugin's folder";
  if (!/\.(ts|js|mjs)$/.test(entry)) return "entry.daemon must be a .ts, .js or .mjs file";
  return undefined;
}

/**
 * The table prefix of `id`'s own tables: `p_<id>__`, its dashes as underscores, then two. An id has no two dashes in a
 * row and ends in a letter or digit, so no id's prefix starts another's (`a` owns `p_a__*`, `a-b` owns `p_a_b__*`).
 */
export const ownTablePrefix = (id: string) => `p_${id.replaceAll("-", "_")}__`;

/**
 * `raw` (a package.json's value) as a manifest, or a `ManifestError` saying the first thing wrong. The id, the version
 * and `engines`, the grants against what it provides, its tables and its unstable contributions are all checked here;
 * what its code does is checked when it runs (`describe` and `activate` must match `provides`).
 */
export function validateManifest(raw: unknown, context: ManifestContext): PluginManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ManifestError("its package.json is not an object");
  const household = (raw as Record<string, unknown>).household;
  if (household && typeof household === "object" && !Array.isArray(household)) {
    const future = FUTURE_FIELDS.find((field) => Object.hasOwn(household, field));
    if (future) throw new ManifestError(`household.${future} is not supported by this Household`);
    // Settings are written in household.yaml as plain text, shown in the admin and by `house plugin settings`: no
    // secret goes there. Said in a sentence, not as an unknown key.
    const properties = (household as { settings?: { properties?: unknown } }).settings?.properties;
    if (properties && typeof properties === "object") {
      for (const [name, setting] of Object.entries(properties)) {
        if (OBJECT_MEMBERS.includes(name)) throw new ManifestError(`household.settings.properties.${name}: a setting's name may not be one every object already has (constructor, toString, valueOf, …)`);
        if (setting && typeof setting === "object" && ["secret", "writeOnly", "format"].some((key) => Object.hasOwn(setting, key))) {
          throw new ManifestError(`household.settings.properties.${name.slice(0, 40)}: a plugin's settings can't be secret in this Household (they are kept in household.yaml as plain text and shown)`);
        }
      }
    }
  }
  const parsed = packageSchema.safeParse(raw);
  if (!parsed.success) throw new ManifestError(issueWords(parsed.error));
  const { household: own, engines, version, name } = parsed.data;
  const id = own.id;
  for (const [setting, { title }] of Object.entries(own.settings?.properties ?? {})) {
    if (soundsSecret(setting) || (title !== undefined && soundsSecret(title))) {
      throw new ManifestError(`household.settings.properties.${setting}: its name or title says it holds a secret (a password, token or key); plugin settings are plain text in household.yaml and shown in the admin, so they can't hold one`);
    }
  }
  if (!PLUGIN_ID.test(id)) throw new ManifestError("household.id must be 3 to 40 characters: lower-case letters, digits and single dashes, starting with a letter");
  // Its id may be the name of one of Household's own tags only when its legacy grant gives it that very tag.
  const keepsTag = context.legacyTag === `household-${id}` && CORE_TAG_NAMES.includes(id) && !RESERVED_NAMES.has(id);
  // A feature's name is the id of only the plugin the registry gives that feature to (`preview`), never another's.
  const featureId = context.featureNames?.has(id) && !context.legacyFeatures?.includes(id);
  if ((RESERVED_PLUGIN_IDS.includes(id) && !keepsTag) || context.reservedIds.has(id) || featureId) throw new ManifestError(`the id ${id} is reserved for Household`);
  // A local plugin's tools are `<id>_…`: an id under Household's own names (`household-connectors-google`) would give
  // them names that pass for Household's. Only these two words: others (a core tool's first word) stay free, so a
  // plugin loading today never fails after an update adds a tool.
  const under = context.bundled ? undefined : ["household", "house"].find((prefix) => id.startsWith(`${prefix}-`));
  if (under !== undefined) throw new ManifestError(`the id ${id} would name its tools as Household's own (${under}_…); choose an id that does not start with ${under}-`);
  // A bundled plugin ships inside Household, so it is always exactly this version: its `engines` (if any) is not
  // checked, and a release never has to move it. A local one says which Household it is made for, and is checked.
  const range = context.bundled ? undefined : engines?.household;
  if (!context.bundled) {
    if (range === undefined) throw new ManifestError("engines: must say which Household it runs on (engines.household)");
    if (!satisfies(context.version, range)) {
      if (!comparators(range)) throw new ManifestError("engines.household is not a version range Household reads (like >=0.21.0 <0.22.0)");
      throw new ManifestError(`it is made for Household ${range}, and this is ${context.version}`);
    }
  }
  const entry = entryProblem(own.entry.daemon);
  if (entry) throw new ManifestError(entry);
  const grants = [...new Set(own.grants)];
  // Acting in a bot's or an inbox's name is the registry's to give (D17), never a manifest's alone.
  // Programs are not open to local plugins (P5.9 decision: until step 8 at the earliest): not even to one added over a
  // built-in one with --override, whatever Household's registry gives that built-in one (`mail`).
  if (grants.includes("process") && !context.bundled) throw new ManifestError("it asks for the grant process, which Household doesn't open to other plugins yet");
  const unopened = grants.find((grant) => REGISTRY_GRANTS.includes(grant) && !context.legacyGrants?.includes(grant));
  if (unopened !== undefined) throw new ManifestError(`it asks for the grant ${unopened}, which Household doesn't open to other plugins yet`);
  if (grants.includes("bot-turns") && !context.legacyOrigins?.length) throw new ManifestError("it asks for the grant bot-turns, and Household's registry gives it no origin of messages");
  if (grants.includes("inbox-delivery") && !context.legacyOrigins?.includes("inbox")) throw new ManifestError("it asks for the grant inbox-delivery, and Household's registry gives it no origin inbox");
  const ownerRequests = [...new Set(own.ownerRequests ?? [])];
  if (ownerRequests.length && !grants.includes("owner-requests")) throw new ManifestError("it names owner requests (household.ownerRequests) without the grant owner-requests");
  if (grants.includes("owner-requests") && !ownerRequests.length) throw new ManifestError("it asks for the grant owner-requests without naming their kinds (household.ownerRequests)");
  const foreignKind = ownerRequests.find((kind) => !context.legacyOwnerRequests?.includes(kind));
  if (foreignKind !== undefined) throw new ManifestError(`household.ownerRequests: ${foreignKind} is not a kind Household's registry gives this plugin`);
  const provides = own.provides ?? {};
  // Its tools are gated by the switch Household's registry keeps for it: a switch of its own would never be the one that counts.
  if (context.legacyToolSwitch !== undefined && provides.switch) throw new ManifestError(`its tools are turned on and off by the switch ${context.legacyToolSwitch}, which Household's registry keeps for it: it can't have a switch of its own (provides.switch)`);
  // An id that is a feature's name has that feature as its switch, kept from before: no second switch of the same name.
  if (context.featureNames?.has(id) && provides.switch) throw new ManifestError(`its switch is ${id}, the one Household's registry gives it: it has no switch of its own (provides.switch)`);
  const needs = (grant: PluginGrant, what: string) => {
    if (!grants.includes(grant)) throw new ManifestError(`it provides ${what} without the grant ${grant}`);
  };
  if (provides.channelKinds?.length || provides.platforms?.length) needs("messenger", "a messenger");
  if (provides.contextTag !== undefined) needs("bot-context", "a context tag");
  if (provides.botData) needs("storage", "bots' data");
  if (provides.contextTag !== undefined && provides.contextTag !== `household-${id}`) throw new ManifestError(`its context tag must be household-${id}`);
  for (const feature of provides.features ?? []) {
    if (!context.legacyFeatures?.includes(feature)) throw new ManifestError(`the feature ${feature} is not one this plugin may bring (only its own switch, provides.switch)`);
  }
  for (const table of own.data?.tables ?? []) {
    if (!table.startsWith(ownTablePrefix(id)) && !context.legacyTables?.includes(table)) throw new ManifestError(`the table ${table} is not its own: its tables are named ${ownTablePrefix(id)}…`);
  }
  if (own.data?.tables?.length) needs("storage", "tables");
  if (own.data?.holdsSecrets) needs("storage", "data holding secrets");
  for (const required of own.settings?.required ?? []) {
    if (!Object.hasOwn(own.settings!.properties, required)) throw new ManifestError(`settings.required names ${JSON.stringify(required.slice(0, 40))}, which is not one of its settings`);
  }
  // Its outbound hosts, each canonical: exact ones only for a bundled plugin, a wildcard never over a public suffix.
  let outbound: OutboundEntry[] | undefined;
  if (own.outbound) {
    needs("outbound", "outbound hosts");
    const seen = new Map<string, OutboundEntry>();
    for (const text of own.outbound.hosts) {
      const entry = parseOutboundEntry(text, { wildcards: !context.bundled });
      if ("refused" in entry) throw new ManifestError(entry.refused);
      seen.set(formatOutboundEntry(entry), entry);
    }
    outbound = [...seen.values()];
  } else if (grants.includes("outbound")) throw new ManifestError("it asks for the grant outbound without naming its hosts (household.outbound.hosts)");
  // Connectors and credential sources (D15): their names checked here as far as a manifest alone can tell; who else
  // holds a name (Household, another plugin, accounts and waiting changes kept) is the host's to say, at add and load.
  if (provides.connectors?.length) needs("connector", "connectors");
  for (const kind of provides.connectors ?? []) if (NEVER_CONNECTOR_KINDS.includes(kind)) throw new ManifestError(`the connector kind ${kind} is reserved: Household's own tools are named after it`);
  if (new Set(provides.connectors ?? []).size !== (provides.connectors ?? []).length) throw new ManifestError("it names a connector kind twice");
  if (provides.credentialSources?.length) needs("credential-source", "credential sources");
  if (new Set((provides.credentialSources ?? []).map((source) => source.id)).size !== (provides.credentialSources ?? []).length) throw new ManifestError("it names a credential source twice");
  const canonicalHosts = (list: readonly string[], where: string) => [...new Set(list.map((text) => {
    const host = secretHost(text);
    if ("problem" in host) throw new ManifestError(`${where}: ${host.problem}`);
    return host.port === 443 ? host.host : `${host.host}:${host.port}`;
  }))];
  const credentialSources = (provides.credentialSources ?? []).map((source) => {
    const utility = source.utility;
    if (!utility) return { id: source.id, hosts: canonicalHosts(source.hosts, "provides.credentialSources") };
    // A VM booted with a sign-in's tokens in it: only an image Household ships and locks, never a local plugin's (Q1).
    if (!context.bundled) throw new ManifestError(`its credential source ${source.id} boots sign-in VMs (utility): only Household's own plugins may, until plugins can be published`);
    const env = utility.env ?? {};
    const problem = utilityProblem({ image: utility.image.harness, home: utility.home, env });
    if (problem) throw new ManifestError(`its credential source ${source.id}: ${problem}`);
    return { id: source.id, hosts: canonicalHosts(source.hosts, "provides.credentialSources"), utility: { image: { harness: utility.image.harness }, home: utility.home, hosts: canonicalHosts(utility.hosts, `provides.credentialSources ${source.id}'s utility`), env: { ...env } } };
  });
  if (grants.includes("connector") && !provides.connectors?.length) throw new ManifestError("it asks for the grant connector without naming its kinds (provides.connectors)");
  if (grants.includes("credential-source") && !provides.credentialSources?.length) throw new ManifestError("it asks for the grant credential-source without naming its sources (provides.credentialSources)");
  for (const [grant, other] of [["connector", "bot-tools"], ["credential-source", "bot-tools"]] as const) {
    if (grants.includes(grant) && grants.includes(other)) throw new ManifestError(`it asks for the grants ${grant} and ${other} together: Household makes a connector's tools itself, and a credential source gives bots no tools`);
  }
  // Inbox sources (p5-design.md §3.0, §3.7): kinds of its own, never one Household describes; owner destinations only
  // for the kinds it reads. Who else holds a kind (another installed plugin) is the host's to say, at add and load.
  if (provides.inboxSources?.length) needs("inbox-source", "inbox sources");
  if (grants.includes("inbox-source") && !provides.inboxSources?.length) throw new ManifestError("it asks for the grant inbox-source without naming its kinds (provides.inboxSources)");
  if (new Set(provides.inboxSources ?? []).size !== (provides.inboxSources ?? []).length) throw new ManifestError("it names an inbox source kind twice");
  for (const kind of provides.inboxSources ?? []) if (coreInboxKind(kind)) throw new ManifestError(`the inbox source kind ${kind} is Household's own`);
  if (grants.includes("owner-outbound") && !provides.inboxSources?.length) throw new ManifestError("it asks for the grant owner-outbound without the inbox sources whose addresses it reaches (provides.inboxSources)");
  // Harnesses (p6-design.md §2.1): bundled ones only (or a local one in place of one), alone with what a harness may be.
  if (provides.harnesses?.length) needs("harness", "harnesses");
  if (grants.includes("harness") && !provides.harnesses?.length) throw new ManifestError("it asks for the grant harness without naming its harnesses (provides.harnesses)");
  if (grants.includes("harness")) {
    const other = HARNESS_REFUSED_GRANTS.find((grant) => grants.includes(grant));
    if (other) throw new ManifestError(`it asks for the grants harness and ${other} together: a harness talks to its provider only from inside its bots' VMs, through Household's gateway`);
    if (!context.bundled && !context.override) throw new ManifestError("it provides a harness, and this Household runs harnesses only of its own plugins (or one added in place of one with --override)");
    // Not frozen yet (@unstable until the public SDK): a local one is made for one minor version.
    if (range !== undefined && !withinOneMinor(range)) throw new ManifestError("a harness is not frozen yet: a plugin providing one is made for one minor version of Household (engines.household like >=0.24.0 <0.25.0)");
  }
  const harnesses = harnessesOf(provides.harnesses ?? [], context);
  let connect: PluginManifest["connect"];
  if (own.connect) {
    if (!grants.includes("connector") && !grants.includes("credential-source")) throw new ManifestError("it says how accounts are connected (household.connect) without the grant connector or credential-source");
    const browserHosts = (own.connect.browserHosts ?? []).map((text) => {
      const entry = parseOutboundEntry(text, { wildcards: false });
      if ("refused" in entry) throw new ManifestError(entry.refused.replace("household.outbound.hosts", "household.connect.browserHosts"));
      if (text.includes(":")) throw new ManifestError(`household.connect.browserHosts: ${JSON.stringify(text.slice(0, 80))} must be a host alone (a browser opens it over https)`);
      return entry.host;
    });
    const pasteRedirects = (own.connect.pasteRedirects ?? []).map((text) => {
      const problem = pasteRedirectProblem(text);
      if (problem) throw new ManifestError(`household.connect.pasteRedirects: ${JSON.stringify(text.slice(0, 80))} ${problem}`);
      return text;
    });
    connect = { browserHosts: [...new Set(browserHosts)], pasteRedirects: [...new Set(pasteRedirects)] };
  }
  const hostEnv = [...new Set(own.hostEnv ?? [])];
  for (const name of hostEnv) {
    if (context.legacyEnv?.includes(name)) continue;
    if (!name.startsWith(ownEnvPrefix(id)) || !/^[A-Z0-9_]{1,64}$/.test(name.slice(ownEnvPrefix(id).length))) {
      throw new ManifestError(`household.hostEnv: ${JSON.stringify(name.slice(0, 80))} is not one of its own: its variables are named ${ownEnvPrefix(id)}… (upper-case letters, digits and _)`);
    }
  }
  const guest = guestOf(own.guest, grants, id, context);
  const processes = processesOf(own.processes, grants, guest);
  // The messenger contract is frozen (`messenger@1`): any range. Only its channels' tools are not (`Channel.tools`,
  // @unstable): taken from a plugin made for one minor version (a bundled one ships with Household, so always).
  const unstable = (grants.includes("messenger") || grants.includes("harness")) && (range === undefined || withinOneMinor(range));
  return {
    name, version, ...(range === undefined ? {} : { engines: { household: range } }), id, label: own.label, description: own.description,
    defaultEnabled: context.bundled ? own.defaultEnabled ?? false : false,
    entry: own.entry, grants, provides: { ...withoutHarnesses(provides), ...(credentialSources.length ? { credentialSources } : {}), ...(harnesses.length ? { harnesses } : {}) }, ...(own.settings ? { settings: own.settings } : {}), ...(own.data ? { data: own.data } : {}), ...(outbound ? { outbound } : {}),
    ...(connect ? { connect } : {}), ...(hostEnv.length ? { hostEnv } : {}), ...(guest ? { guest } : {}), ...(ownerRequests.length ? { ownerRequests } : {}), ...(processes ? { processes } : {}), unstable,
  };
}

/**
 * Its programs (`household.processes`, p5-design.md §3.8), checked as far as a manifest alone can tell: with the grant
 * `process` (and that grant with programs), at most `PROCESS_IDS_MAX`, each id once, each script a `.py` file inside the
 * plugin's folder, outside its skills' folders (data for bots). Whether the file is there, and its size, is the scan's.
 */
function processesOf(given: z.infer<typeof householdSchema>["processes"], grants: readonly PluginGrant[], guest: PluginManifest["guest"]): ManifestProcess[] | undefined {
  if (!given) {
    if (grants.includes("process")) throw new ManifestError("it asks for the grant process without declaring its programs (household.processes)");
    return undefined;
  }
  if (!grants.includes("process")) throw new ManifestError("it declares programs (household.processes) without the grant process");
  const ids = new Set<string>();
  return given.map((each) => {
    const shown = JSON.stringify(each.id.slice(0, 40));
    if (!PROCESS_ID.test(each.id)) throw new ManifestError(`household.processes: the id ${shown} must be lower case letters, digits and -, a letter first, at most 30 characters`);
    if (ids.has(each.id)) throw new ManifestError(`household.processes names the id ${each.id} twice`);
    ids.add(each.id);
    const script = JSON.stringify(each.script.slice(0, 80));
    const problem = relativeProblem(each.script, true);
    if (problem) throw new ManifestError(`household.processes: the script ${script} ${problem.replace("a folder of the plugin's", "a file of the plugin's")}`);
    if (!each.script.endsWith(".py")) throw new ManifestError(`household.processes: the script ${script} must be a .py file (python3 runs it)`);
    const rest = each.script.slice(2);
    if ((guest?.skills ?? []).some((skill) => rest.startsWith(`${skill.path.slice(2)}/`))) throw new ManifestError(`household.processes: the script ${script} is in one of its skills' folders, which hold data for bots only`);
    return { id: each.id, run: each.run, script: each.script, concurrency: each.concurrency ?? PROCESS_CONCURRENCY_DEFAULT };
  });
}

/** A program as the owner is shown it: its interpreter and its script's file name (`python3 driver.py`). */
export const programWords = (program: Pick<ManifestProcess, "run" | "script">) => `${program.run} ${program.script.split("/").at(-1)}`;

/**
 * Its skills (`household.guest.skills`), checked as far as a manifest alone can tell: with the grant `guest-skills` (and
 * that grant with skills), each a folder inside the plugin's, named for the plugin, once each. What the folders hold is
 * checked on the files (infra/skill-copy.ts); who else holds a name is the host's to say.
 */
function guestOf(given: z.infer<typeof householdSchema>["guest"], grants: readonly PluginGrant[], id: string, context: ManifestContext): PluginManifest["guest"] {
  if (!given) {
    if (grants.includes("guest-skills")) throw new ManifestError("it asks for the grant guest-skills without naming its skills (household.guest.skills)");
    return undefined;
  }
  if (!grants.includes("guest-skills")) throw new ManifestError("it gives bots skills (household.guest.skills) without the grant guest-skills");
  const names = new Set<string>();
  const skills = given.skills.map((path) => {
    const shown = JSON.stringify(path.slice(0, 80));
    const problem = relativeProblem(path, true);
    if (problem) throw new ManifestError(`household.guest.skills: ${shown} ${problem}`);
    const name = path.split("/").at(-1)!;
    const nameProblem = pluginSkillNameProblem(name, id, context.legacySkills);
    if (nameProblem) throw new ManifestError(`household.guest.skills: ${shown}: ${nameProblem}`);
    if (names.has(name)) throw new ManifestError(`household.guest.skills names the skill ${name} twice`);
    names.add(name);
    return { name, path };
  });
  return { skills };
}

/** Where a harness keeps its files in its bots, as the owner is shown it (`files`): one phrase per path. */
export const harnessFilesWords = (files: HarnessFiles): string[] => [
  ...(files.skills === undefined ? [] : [`user skills in ~/${files.skills}`]),
  ...(files.workspaceSkills === undefined ? [] : [`project skills in ~/work/${files.workspaceSkills}`]),
  ...(files.instructions === undefined ? [] : [`instructions in ~/work/${files.instructions}`]),
  ...(files.instructionOverrides ?? []).map((path) => `a file that would hide its instructions in ~/work/${path}`),
  ...(files.formerInstructions ?? []).map((path) => `an old instructions link it retires in ~/${path}`),
  ...(files.session === undefined ? [] : [`its session in ~/${files.session}`]),
];

/** The image a harness runs from, as the owner is shown it: built from the plugin's folder (pinned by the release), or Household's own. */
export const harnessImageWords = (harness: Pick<ManifestHarness, "name" | "image">): string =>
  !harness.image ? `household-agent-${harness.name} (the one Household ships)` : "ref" in harness.image ? harness.image.ref : `household-agent-${harness.name}`;

/** What a manifest names that its grants' words show (`grantWords`). */
export const grantNamesOf = (manifest: Pick<PluginManifest, "outbound" | "provides" | "connect" | "guest" | "ownerRequests" | "processes">): GrantNames => ({
  harnesses: (manifest.provides.harnesses ?? []).map((harness) => ({ name: harness.name, image: harnessImageWords(harness), wire: harness.wire, ...(harness.accountConnectors ? { accountConnectors: harness.accountConnectors } : {}), envNames: harness.envNames, files: harnessFilesWords(harness.files) })),
  outbound: (manifest.outbound ?? []).map(formatOutboundEntry),
  connectors: manifest.provides.connectors ?? [],
  sourceHosts: [...new Set((manifest.provides.credentialSources ?? []).flatMap((source) => source.hosts))],
  ...((manifest.provides.credentialSources ?? []).some((source) => source.utility) ? { utilities: (manifest.provides.credentialSources ?? []).flatMap((source) => (source.utility ? [{ image: `household-agent-${source.utility.image.harness}`, hosts: source.utility.hosts }] : [])) } : {}),
  browserHosts: manifest.connect?.browserHosts ?? [],
  pasteRedirects: manifest.connect?.pasteRedirects ?? [],
  skills: (manifest.guest?.skills ?? []).map((skill) => skill.name),
  ownerRequests: manifest.ownerRequests ?? [],
  inboxSources: manifest.provides.inboxSources ?? [],
  processes: (manifest.processes ?? []).map(programWords),
});

/**
 * What `plugins.<id>` says in household.yaml that core reads: `enabled` and `settings`. Anything else there is the
 * plugin's own business and kept as written; a section that is not a map, or whose `enabled` is not a switch, is
 * refused (the plugin is failed then, the YAML left as written).
 */
/** What a plugin's section (`plugins.<id>`) holds; any other word is kept and unread (`sectionWarning`). */
const SECTION_KEYS: ReadonlySet<string> = new Set(["enabled", "settings"]);

/**
 * The words a plugin's section holds that Household does not read (a typo, `enabld: true`, or a newer release's), said
 * as a warning: the plugin works on as the rest of its section says, never failed or turned off for them. Undefined when
 * there are none, or the section is not a map (`pluginSection` says that).
 */
export function sectionWarning(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const unknown = Object.keys(raw).filter((key) => !SECTION_KEYS.has(key));
  return unknown.length ? `its section in household.yaml has ${unknown.map((key) => `'${shownName(key, "key")}'`).join(", ")}, which Household does not read: only enabled and settings` : undefined;
}

/**
 * A plugin not working, in the owner's words: with its problem when it is known (`problem`), else where to read it.
 * Never "off": turning it on is not what brings it back.
 */
export const notWorking = (problem?: string): string => (problem ? `not working (${problem})` : "not working (`house plugin ls` says why)");

export function pluginSection(raw: unknown): { enabled?: boolean; settings?: unknown } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new HouseholdError("its section in household.yaml must be a map (enabled, settings)");
  const section = raw as Record<string, unknown>;
  if (section.enabled !== undefined && typeof section.enabled !== "boolean") throw new HouseholdError("its enabled in household.yaml must be true or false");
  return { ...(section.enabled === undefined ? {} : { enabled: section.enabled as boolean }), ...(section.settings === undefined ? {} : { settings: section.settings }) };
}
