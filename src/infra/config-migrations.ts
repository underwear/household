import { isAlias, isMap, isScalar, isSeq, visit, type Document, type Node, type YAMLMap } from "yaml";
import { CAPABILITY_TEMPLATES, GENERAL_SCOUT, LEGACY_BROWSER_INSTALL_HOSTS, LEGACY_NODE_INSTALLS } from "../builtin-capabilities";
import { HouseholdError } from "../core/errors";
import { DEFAULT_WORKSPACE_RESOURCES, workspaceBudget } from "../core/resources";
import { formatAllowEntry } from "../core/network-policy";
import { createHash } from "node:crypto";
import { defaultInboxTitle, INBOX_KIND_NAMES, namesAddress, pollSourceSchema, type PollSource } from "../core/house-inboxes";
import { setIn } from "./yaml-doc";

/**
 * A change to household.yaml that this Household reads differently from what earlier ones wrote. Each runs once,
 * in order of its id (shared with the state migrations in app/migrations.ts: one sequence, append only, never
 * renumbered); the config's `version` is the id of the last one it has had. A step changes only the YAML document
 * and must be harmless on a config that has nothing of what it rewrites (a fresh one, or one that never had it).
 */
export interface ConfigMigration {
  id: number;
  /** What it does, in a few words: shown by `house migrate` and logged when it runs. */
  name: string;
  store: "config";
  change(doc: Document): void;
}

export const CONFIG_MIGRATIONS: readonly ConfigMigration[] = [
  { id: 1, store: "config", name: "a workspace's default scout becomes the General scout", change: migrateDefaultScouts },
  { id: 2, store: "config", name: "scouts' maximum run time is dropped", change: (doc) => { for (const path of legacyTimeouts(doc)) doc.deleteIn(path); } },
  { id: 3, store: "config", name: "the browser and dev capabilities install Node.js 22", change: migrateNodeInstalls },
  { id: 4, store: "config", name: "secrets belong to individual workspaces", change: migrateHouseSecrets },
  { id: 5, store: "config", name: "workspace CPU/RAM budgets replace sideworker count limits", change: migrateResourceBudgets },
  { id: 6, store: "config", name: "sideworkers' default VM size is dropped: bots size each one", change: (doc) => { for (const house of houseNames(doc)) doc.deleteIn(["houses", house, "sideworkerLimits"]); } },
  { id: 7, store: "config", name: "inboxes become a workspace feature, on where a workspace has inboxes", change: migrateInboxesFeature },
  { id: 8, store: "config", name: "the browser, media and dev capabilities say where their install scripts download from", change: migrateInstallHosts },
  { id: 9, store: "config", name: "the browser capability downloads Chromium from Google's storage too", change: migrateBrowserStorage },
  { id: 10, store: "config", name: "inbox names made from what they watch (an address, a server, a bot) become a name by their kind", change: migrateInboxTitles },
  { id: 14, store: "config", name: "owners left behind by removed HTTP endpoints are removed", change: migrateEndpointOwners },
  { id: 15, store: "config", name: "scouts and sideworkers are off in a new workspace: each workspace has its switches written out as they were", change: migrateHelperSwitches },
];

/** The houses the config names. */
function houseNames(doc: Document): string[] {
  const houses = doc.getIn(["houses"]);
  return isMap(houses) ? houses.items.flatMap(pair => isScalar(pair.key) ? [String(pair.key.value)] : []) : [];
}

/** A sideworker's VM size when the config set none, as earlier Households had it (migration 5 still needs it). */
const LEGACY_SIDEWORKER_SIZE = { cpus: 2, memoryMiB: 1024 };

/** The config version this Household writes: a config with a newer one is from a newer Household, and not read. */
export const CONFIG_VERSION = Math.max(0, ...CONFIG_MIGRATIONS.map((migration) => migration.id));

/** Houses whose config still has a default scout: the capabilities pets once assembled a scout from. */
function legacyDefaultScouts(doc: Document): string[] {
  const houses = doc.getIn(["houses"]);
  return isMap(houses) ? houses.items.flatMap(pair => isScalar(pair.key) && doc.hasIn(["houses", pair.key.value, "defaultScout"]) ? [String(pair.key.value)] : []) : [];
}

/** Where the config still gives scouts a maximum run time: the house's limits, and each scout's own resources. */
function legacyTimeouts(doc: Document): unknown[][] {
  const houses = doc.getIn(["houses"]);
  if (!isMap(houses)) return [];
  return houses.items.flatMap(pair => {
    if (!isScalar(pair.key)) return [];
    const house = pair.key.value;
    const scouts = doc.getIn(["houses", house, "scouts"]);
    const own = isSeq(scouts) ? scouts.items.map((_, index) => ["houses", house, "scouts", index, "resources", "timeoutMinutes"]) : [];
    return [["houses", house, "scoutLimits", "timeoutMinutes"], ...own].filter(path => doc.hasIn(path));
  });
}

/**
 * A default scout becomes the General scout: a named scout of the capabilities it had switched on (unless the house
 * already has one called general), so its pets keep calling the same thing, by name.
 */
function migrateDefaultScouts(doc: Document): void {
  for (const house of legacyDefaultScouts(doc)) {
    const on = doc.getIn(["houses", house, "defaultScout", "capabilities"]);
    const names = on && isSeq(on) ? on.items.flatMap(item => isScalar(item) && typeof item.value === "string" ? [item.value] : []) : [];
    const scouts = doc.getIn(["houses", house, "scouts"]);
    const taken = isSeq(scouts) && scouts.items.some(item => isMap(item) && item.get("name") === GENERAL_SCOUT.name);
    if (!taken) {
      const general = { ...GENERAL_SCOUT, capabilities: names };
      if (isSeq(scouts)) scouts.items.push(doc.createNode(general)); else setIn(doc, ["houses", house, "scouts"], doc.createNode([general]));
    }
    doc.deleteIn(["houses", house, "defaultScout"]);
  }
}

/**
 * The browser and dev capabilities as their templates made them, with Debian's Node.js 18 (today's Playwright will
 * not run on it), get the templates' install script now. One the owner changed is theirs: left as it is.
 */
function migrateNodeInstalls(doc: Document): void {
  const houses = doc.getIn(["houses"]);
  if (!isMap(houses)) return;
  for (const pair of houses.items) {
    if (!isScalar(pair.key)) continue;
    const capabilities = doc.getIn(["houses", pair.key.value, "capabilities"]);
    if (!isSeq(capabilities)) continue;
    for (const item of capabilities.items) {
      if (!isMap(item)) continue;
      const name = item.get("name");
      const legacy = typeof name === "string" ? LEGACY_NODE_INSTALLS[name] : undefined;
      const template = CAPABILITY_TEMPLATES.find(each => each.name === name);
      if (legacy && template && item.get("install") === legacy) item.set("install", template.install);
    }
  }
}

/** Copy legacy shared credentials to their existing recipients, then remove the global catalog.
 * Never discard an orphan or overwrite a local credential: the operator can resolve it from the backup.
 */
export function migrateHouseSecrets(doc: Document): void {
  if (!doc.hasIn(["secrets"])) return;
  // Materialize aliases before removing their anchors or copying credentials between houses.
  visit(doc, { Alias: (_key, node) => doc.createNode(node.toJS(doc)) });
  const secrets = doc.getIn(["secrets"]);
  if (secrets == null) { doc.deleteIn(["secrets"]); return; }
  if (!isMap(secrets)) throw new HouseholdError("Legacy secrets must be a mapping");
  const houses = doc.getIn(["houses"]);
  const names = isMap(houses) ? houses.items.map(pair => String(isScalar(pair.key) ? pair.key.value : "")) : [];
  const copies: { house: string; name: string; value: YAMLMap }[] = [];
  for (const pair of secrets.items) {
    if (!isScalar(pair.key) || !isMap(pair.value)) throw new HouseholdError("Invalid legacy secret entry");
    const name = String(pair.key.value);
    const recipients = pair.value.get("houses");
    if (recipients !== undefined && (!isSeq(recipients) || !recipients.items.length || recipients.items.some(item => !isScalar(item) || typeof item.value !== "string")))
      throw new HouseholdError(`Secret '${name}' has invalid workspaces`);
    // A house removed since it was named here got nothing anyway (removing a house never touched the secrets): skipped.
    const named = isSeq(recipients) ? recipients.items.map(item => String((item as { value: unknown }).value)) : names;
    const targets = named.filter(house => names.includes(house));
    if (!targets.length)
      throw new HouseholdError(`Secret '${name}' has no existing destination workspace; assign it before migrating`);
    for (const house of new Set(targets)) {
      if (doc.hasIn(["houses", house, "secrets", name])) throw new HouseholdError(`Secret '${house}/${name}' already exists; resolve the legacy conflict before migrating`);
      const value = pair.value.clone() as YAMLMap;
      value.delete("houses");
      visit(value, { Node: (_key, node) => { if ("anchor" in node) delete node.anchor; } });
      copies.push({ house, name, value });
    }
  }
  for (const { house, name, value } of copies) setIn(doc, ["houses", house, "secrets", name], value);
  doc.deleteIn(["secrets"]);
}

/** Preserve a legacy zero-count off switch using feature flags; retain the VM size defaults. */
function migrateResourceBudgets(doc: Document): void {
  const houses = doc.getIn(["houses"]);
  if (!isMap(houses)) return;
  for (const pair of houses.items) {
    if (!isScalar(pair.key)) continue;
    const path = ["houses", String(pair.key.value)];
    const node = doc.getIn(path);
    if (!isMap(node)) continue;
    const raw = node.toJSON() as { resources?: { cpus: number; memoryMiB: number }; pets?: Record<string, { cpus?: number; memoryMiB?: number } | null>; scoutLimits?: { maxScouts?: number }; sideworkerLimits?: { maxWorkers?: number; cpus?: number; memoryMiB?: number } };
    if (!raw.resources) {
      const { reserved } = workspaceBudget({ pets: Object.entries(raw.pets ?? {}).map(([name, pet]) => ({ name, ...pet })) });
      // Room for one helper of the workspace's own size beside its pets, unless both helpers were off (zero counts):
      // pets alone filling the default would otherwise refuse every scout and sideworker they ran before.
      const helpersOn = raw.scoutLimits?.maxScouts !== 0 || raw.sideworkerLimits?.maxWorkers !== 0;
      const helper = helpersOn ? { cpus: raw.sideworkerLimits?.cpus ?? LEGACY_SIDEWORKER_SIZE.cpus, memoryMiB: raw.sideworkerLimits?.memoryMiB ?? LEGACY_SIDEWORKER_SIZE.memoryMiB } : { cpus: 0, memoryMiB: 0 };
      setIn(doc, [...path, "resources"], doc.createNode({
        cpus: Math.max(DEFAULT_WORKSPACE_RESOURCES.cpus, reserved.cpus + helper.cpus),
        memoryMiB: Math.max(DEFAULT_WORKSPACE_RESOURCES.memoryMiB, reserved.memoryMiB + helper.memoryMiB),
      }));
    }
    for (const [field, count, feature] of [["scoutLimits", "maxScouts", "scouts"], ["sideworkerLimits", "maxWorkers", "sideworkers"]]) {
      if (doc.getIn([...path, field!, count!]) === 0) setIn(doc, [...path, "features", feature!], doc.createNode(false));
      if (doc.hasIn([...path, field!, count!])) doc.deleteIn([...path, field!, count!]);
    }
  }
}

/** Inboxes are off by default now: a workspace that already has inboxes keeps them working (unless it says otherwise). */
export function migrateInboxesFeature(doc: Document): void {
  for (const house of houseNames(doc)) {
    const inboxes = doc.getIn(["houses", house, "inboxes"]);
    if (!isSeq(inboxes) || !inboxes.items.length || doc.hasIn(["houses", house, "features", "inboxes"])) continue;
    setIn(doc, ["houses", house, "features", "inboxes"], doc.createNode(true));
  }
}

/**
 * A template's install script, as it came, gets the hosts it downloads from: a scout whose other capabilities limit
 * its network can install it now. One the owner changed, or that names its install hosts already, stays as it is.
 */
export function migrateInstallHosts(doc: Document): void {
  for (const house of houseNames(doc)) {
    const capabilities = doc.getIn(["houses", house, "capabilities"]);
    if (!isSeq(capabilities)) continue;
    for (const item of capabilities.items) {
      if (!isMap(item) || item.has("installHosts")) continue;
      const template = CAPABILITY_TEMPLATES.find(each => each.name === item.get("name") && each.network.any);
      if (template?.installHosts?.length && item.get("install") === template.install) item.set("installHosts", doc.createNode(template.installHosts.map(formatAllowEntry)));
    }
  }
}

/**
 * Playwright's CDN sends Chrome for Testing downloads on to Google's storage, which migration 8's hosts left out, so a
 * scout limited to its own hosts could not install the browser. A browser capability as it came, with those hosts as
 * migration 8 wrote them, gets the new list; one the owner changed stays as it is.
 */
export function migrateBrowserStorage(doc: Document): void {
  const template = CAPABILITY_TEMPLATES.find(each => each.name === "browser")!;
  for (const house of houseNames(doc)) {
    const capabilities = doc.getIn(["houses", house, "capabilities"]);
    if (!isSeq(capabilities)) continue;
    for (const item of capabilities.items) {
      if (!isMap(item) || item.get("name") !== "browser" || item.get("install") !== template.install) continue;
      const hosts = item.get("installHosts");
      const listed = isSeq(hosts) ? hosts.items.map(entry => String(isScalar(entry) ? entry.value : entry)) : undefined;
      if (JSON.stringify(listed) === JSON.stringify(LEGACY_BROWSER_INSTALL_HOSTS)) item.set("installHosts", doc.createNode(template.installHosts!.map(formatAllowEntry)));
    }
  }
}

/**
 * The form's labels for each kind of source before this version, the start of an inbox's default name then: frozen
 * here, as they were, to know such a name again. (A messenger bot's default named it by its id, no address: it stays.)
 */
const LEGACY_INBOX_LABELS: Readonly<Record<string, string>> = {
  imap: "IMAP", pop3: "POP3", rss: "RSS / Atom", health: "Health check", "json-watch": "JSON watcher", grafana: "Grafana",
  datadog: "Datadog", http: "Custom HTTP",
};

/**
 * What an inbox's default name showed of what it watched before this version (its URL's host and path, only
 * token-shaped segments masked; a mailbox's user on its server; a bot by its id): frozen here, as it was.
 */
function legacyInboxTarget(source: { url?: unknown; host?: unknown; username?: unknown; token?: unknown }): string | undefined {
  if (typeof source.url === "string") {
    const tokenLike = (segment: string) => {
      const decoded = (() => { try { return decodeURIComponent(segment); } catch { return segment; } })();
      return decoded.includes(":") || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded) || /[A-Za-z0-9_-]{20,}/.test(decoded);
    };
    try {
      const url = new URL(source.url);
      const path = url.pathname === "/" ? "" : url.pathname.split("/").map((segment) => (segment && tokenLike(segment) ? "…" : segment)).join("/");
      return `${url.host}${path}`.slice(0, 200);
    } catch { return undefined; }
  }
  if (typeof source.host === "string") return `${typeof source.username === "string" && source.username ? `${source.username} on ` : ""}${source.host}`.slice(0, 200);
  if (typeof source.token === "string") return `bot ${source.token.split(":")[0]}`;
  return undefined;
}

/** The default name an inbox of `source` had before this version, when it watched something nameable. */
function legacyDefaultTitle(source: Record<string, unknown>): string | undefined {
  const label = typeof source.kind === "string" ? LEGACY_INBOX_LABELS[source.kind] : undefined;
  const target = legacyInboxTarget(source);
  if (!label || !target) return undefined;
  const named = `${label} · ${target}`;
  return named.length <= 100 ? named : `${label} · ${target.split("/")[0]}`.slice(0, 100);
}

/** An inbox item of the config as plain values: its source parsed (none when it is no source this version knows). */
function inboxOf(item: unknown): { name?: string; title?: string; raw: Record<string, unknown>; source?: PollSource } | undefined {
  if (!isMap(item)) return undefined;
  const plain = item.toJSON() as Record<string, unknown>;
  const raw = (plain.source && typeof plain.source === "object" ? plain.source : {}) as Record<string, unknown>;
  const parsed = pollSourceSchema.safeParse(raw);
  return { ...(typeof plain.name === "string" ? { name: plain.name } : {}), ...(typeof plain.title === "string" ? { title: plain.title } : {}), raw, ...(parsed.success ? { source: parsed.data } : {}) };
}

/**
 * An inbox whose name carries what it watches gets today's default, by its kind (`RSS feed 1`): bots see an inbox's
 * name, never its address. Two rules: the default the form made from it before (`<kind> · <host and path>`,
 * `IMAP · me on imap.example.com`), as an exact match; and any name that names its host, path or mailbox user
 * (`namesAddress`, the rule the API applies to new names), its owner's own included. Any other name stays. Its id is
 * renamed by a state migration.
 */
export function migrateInboxTitles(doc: Document): void {
  for (const house of houseNames(doc)) {
    const inboxes = doc.getIn(["houses", house, "inboxes"]);
    if (!isSeq(inboxes)) continue;
    const taken = inboxes.items.flatMap((item) => { const title = isMap(item) ? item.get("title") : undefined; return typeof title === "string" ? [title] : []; });
    for (const item of inboxes.items) {
      const inbox = inboxOf(item);
      if (!inbox?.title || !inbox.source || (inbox.title !== legacyDefaultTitle(inbox.raw) && !namesAddress(inbox.title, inbox.source))) continue;
      const now = defaultInboxTitle(inbox.source.kind, taken);
      taken.push(now);
      (item as YAMLMap).set("title", now);
    }
  }
}

/** The name the admin's form gave an inbox from its title (`web/components/workspace-inboxes.tsx`), before its suffix. */
const formSlug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 35).replace(/^[^a-z]+/, "") || "inbox";

/**
 * The inboxes whose id carries what they watch: the form made it from their old default name
 * (`rss-atom-example-com-feeds-alice-pr-1a2b3c`), or it names their host, path or mailbox user (`namesAddress`). Each
 * with the id its name now gives it, the suffix kept (`rss-feed-1-1a2b3c`; one made from the old id when it has none);
 * by its kind's default when its name still names its address. Any other id stays. A target `reserved` already (an id
 * there is, archived or planned) or another planned here gets the next free `-<n>`: two histories never merge.
 */
export function inboxRenames(doc: Document, reserved: (house: string) => Set<string> = () => new Set()): { house: string; from: string; to: string }[] {
  const renames: { house: string; from: string; to: string }[] = [];
  for (const house of houseNames(doc)) {
    const inboxes = doc.getIn(["houses", house, "inboxes"]);
    if (!isSeq(inboxes)) continue;
    const names = reserved(house);
    for (const item of inboxes.items) if (isMap(item) && typeof item.get("name") === "string") names.add(String(item.get("name")));
    for (const item of inboxes.items) {
      const inbox = inboxOf(item);
      if (!inbox?.name || !inbox.source) continue;
      const old = legacyDefaultTitle(inbox.raw);
      const suffix = /^(.*)-([0-9a-f]{6})$/.exec(inbox.name);
      const fromDefault = !!old && !!suffix && suffix[1] === formSlug(old);
      if (!fromDefault && !namesAddress(inbox.name, inbox.source)) continue;
      const title = inbox.title && !namesAddress(inbox.title, inbox.source) ? inbox.title : defaultInboxTitle(inbox.source.kind);
      const natural = `${formSlug(title)}-${suffix?.[2] ?? createHash("sha256").update(`${house}/${inbox.name}`).digest("hex").slice(0, 6)}`;
      if (natural === inbox.name) continue;
      let to = natural;
      for (let n = 2; names.has(to); n++) to = `${natural}-${n}`;
      names.add(to);
      renames.push({ house, from: inbox.name, to });
    }
  }
  return renames;
}

/**
 * The neutral id an archived inbox (removed from the config; its history kept) gets: `archived-<kind>-<n>`
 * (`archived-rss-feed-2`), the first number no id in `taken` has. Every archived id gets one, one already so shaped
 * too (an id its owner chose may look so and name a host): with no source left, nothing tells how it was made.
 */
export function archivedInboxRename(kind: string | undefined, taken: ReadonlySet<string>): string {
  const kindName = formSlug((kind ? INBOX_KIND_NAMES[kind as PollSource["kind"]] : undefined) ?? "inbox");
  for (let n = 1; ; n++) if (!taken.has(`archived-${kindName}-${n}`)) return `archived-${kindName}-${n}`;
}

/**
 * An HTTP endpoint's caller is an owner named by its path (`people.owners.http`); removing an endpoint left that owner
 * behind before it went with it, and a later endpoint at the same path would have inherited owner trust. Owners of
 * endpoints there now stay.
 */
export function migrateEndpointOwners(doc: Document): void {
  for (const house of houseNames(doc)) {
    const channels = doc.getIn(["houses", house, "channels"]);
    const endpoints = new Set(isSeq(channels) ? channels.items.flatMap((item) => (isMap(item) && item.get("kind") === "http-endpoint" ? [String(item.get("chat")).trim()] : [])) : []);
    const path = ["houses", house, "people", "owners", "http"];
    const node = doc.getIn(path, true);
    const idOf = (item: unknown) => {
      const value = isMap(item) ? item.get("id") : isScalar(item) ? item.value : item;
      return value === undefined || value === null ? "" : String(value).trim();
    };
    if (isSeq(node)) {
      node.items = node.items.filter((item) => endpoints.has(idOf(item)));
      if (node.items.length === 0) doc.deleteIn(path);
    } else if (node !== undefined && node !== null && !(isScalar(node) && node.value === null) && !endpoints.has(idOf(node))) doc.deleteIn(path);
  }
}

/**
 * The scouts and sideworkers switches as a workspace without them read before this version, frozen here
 * (`HOUSE_FEATURES` has today's defaults: both off).
 */
const LEGACY_HELPER_SWITCHES = { scouts: false, sideworkers: true } as const;

/** The node at `path`, each YAML alias on the way followed (`getIn` stops at one): undefined where there is none. */
function resolvedIn(doc: Document, path: readonly string[]): unknown {
  let node: unknown = doc.contents;
  for (const key of path) {
    if (isAlias(node)) node = node.resolve(doc);
    if (!isMap(node)) return undefined;
    node = node.get(key, true);
  }
  return isAlias(node) ? node.resolve(doc) : node;
}

/**
 * Scouts and sideworkers are off in a new workspace now: each workspace gets the switch it does not set written out
 * as it read before (`LEGACY_HELPER_SWITCHES`), so it keeps what it had; one it sets stays as it is. A switch shared
 * by YAML alias is written where the alias points: the same value for every workspace that shares it.
 */
export function migrateHelperSwitches(doc: Document): void {
  const missing = (features: unknown) => (Object.keys(LEGACY_HELPER_SWITCHES) as (keyof typeof LEGACY_HELPER_SWITCHES)[]).filter((name) => !(isMap(features) && features.has(name)));
  for (const house of houseNames(doc)) {
    const node = resolvedIn(doc, ["houses", house]);
    const features = resolvedIn(doc, ["houses", house, "features"]);
    const names = missing(features);
    if (!names.length) continue;
    if (isMap(features)) {
      for (const name of names) features.set(name, doc.createNode(LEGACY_HELPER_SWITCHES[name]));
      continue;
    }
    // No features yet (or an empty `features:`): a map of both, in the workspace's own place.
    const written = doc.createNode(Object.fromEntries(names.map((name) => [name, LEGACY_HELPER_SWITCHES[name]]))) as Node;
    if (isMap(node)) node.set("features", written);
    else if (node === undefined || node === null || (isScalar(node) && node.value === null)) setIn(doc, ["houses", house, "features"], written);
  }
}
