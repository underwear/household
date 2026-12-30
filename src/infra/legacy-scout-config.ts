import { isDeepStrictEqual } from "node:util";
import { isMap, isNode, isScalar, isSeq, parseDocument, type Document, type YAMLMap } from "yaml";
import { z } from "zod";
import { emojiOf } from "../core/emoji";
import { botReference, NAME_PATTERN, PET_NAME_HINT, PET_NAME_PATTERN } from "../core/names";
import { allowEntryError, parseAllowEntry, type AllowEntry } from "../core/network-policy";
import { petCpuSchema, petMemorySchema } from "../core/resources";
import { envProblem } from "../core/secrets";
import type { LegacyScouts } from "../core/scouts";

/*
 * The frozen legacy reader (scouts v2.2 §1): what household.yaml held for scouts until v0.28, read exactly as v0.28
 * read it, and nothing more. Since v0.29 scouts are one standard scout a bot asks for on a Run card: the named scouts
 * (`scouts`), their building blocks (`capabilities`), the oldest `defaultScout` and the routine lists are inert. They
 * stay in the file, untouched (a config edit keeps their text byte for byte: `keepLegacyText`), so going back to
 * v0.28 is a plain swap of the binary, which finds them as they were. Nothing here is offered, run, judged or edited:
 * the config's schema only parses them (a config v0.28 refused is refused, one it took is taken) and the admin and
 * `house scout legacy` show their names and counts (`legacyScoutsOf`). Do not change these schemas: they are what
 * v0.28 wrote. The templates below are here only for the config migrations that rewrote them (1, 3, 8 and 9).
 */

const name = z.string().regex(NAME_PATTERN, `must match ${NAME_PATTERN.source}`);
const petName = botReference(z.string().regex(PET_NAME_PATTERN, PET_NAME_HINT));
const petTitle = z.string().trim().min(1).max(64).regex(/^[^\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]+$/u, "a display name is plain text on one line (no control or direction characters)");
const emoji = z.string().nullable().transform((text, ctx) => {
  const found = text === null ? undefined : emojiOf(text.trim());
  if (found) return found;
  ctx.addIssue({ code: "custom", message: text === null ? 'emoji is empty; quote it in YAML, e.g. emoji: "#️⃣"' : "must be one emoji (🦉, 👩‍💻, 🤖 …), nothing else" });
  return z.NEVER;
});
const endpoint = z.string().transform((text, ctx) => {
  const parsed = parseAllowEntry(text);
  if (parsed) return parsed;
  ctx.addIssue({ code: "custom", message: allowEntryError(text) });
  return z.NEVER;
});
const list = <T extends z.ZodType>(item: T) => z.array(item).nullish().transform((value) => value ?? []);
const agent = z.strictObject({
  agent: name, key: name,
  model: z.string().trim().min(1).max(64).optional(),
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
  mode: z.string().trim().min(1).max(64).optional(),
});

/** A v0.28 named scout ("blueprint"), as its schema read it. */
const scoutDefinitionSchema = z.strictObject({
  name, title: petTitle.optional(), emoji: emoji.optional(),
  description: z.string().trim().min(1).max(1000),
  instructions: z.string().max(100_000).default(""),
  capabilities: z.array(name).max(32).default([]).refine(names => new Set(names).size === names.length, "A capability is listed twice"),
  workspace: z.strictObject({
    repo: z.string().trim().max(2048).refine(repo => { try { return new URL(repo).protocol === "https:"; } catch { return false; } }, "Use an https:// repository URL"),
    branch: z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9._\/-]+$/, "A branch name").optional(),
  }).optional(),
  agent: agent.optional(),
  resources: z.strictObject({ cpus: petCpuSchema.optional(), memoryMiB: petMemorySchema.optional() }).optional(),
  routine: z.array(petName).max(64).refine(names => new Set(names).size === names.length, "A bot is listed twice").optional(),
});
const scoutDefinitionsSchema = z.array(scoutDefinitionSchema).superRefine((scouts, ctx) => {
  if (new Set(scouts.map(scout => scout.name)).size !== scouts.length) ctx.addIssue({ code: "custom", message: "Scout names must be unique within a workspace" });
});
/** What v0.28 dropped on load from earlier scouts (v1 fields, and a required agent and resources). */
const LEGACY_SCOUT_FIELDS = ["setup", "network", "secrets", "login", "files", "call", "key", "model", "reasoningEffort", "mode"];
const withoutTimeout = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "timeoutMinutes")) : value;
const legacyScout = (scout: Record<string, unknown>) => typeof scout.agent === "string"
  ? Object.fromEntries(Object.entries(scout).filter(([key]) => !LEGACY_SCOUT_FIELDS.includes(key) && key !== "agent" && key !== "resources"))
  : Object.fromEntries(Object.entries(scout).filter(([key]) => !LEGACY_SCOUT_FIELDS.includes(key)).map(([key, value]) => [key, key === "resources" ? withoutTimeout(value) : value]));
const scoutsInput = z.preprocess((raw) => Array.isArray(raw) ? raw.map(scout => scout && typeof scout === "object" ? legacyScout(scout as Record<string, unknown>) : scout) : raw, scoutDefinitionsSchema);

/** Scouts once had a maximum run time: v0.28 dropped it from `scoutLimits` on load (the live schema still does). */
export const withoutScoutTimeout = withoutTimeout;

/**
 * The legacy sections of a workspace, as v0.28's schema took them (`reservedEnv`: the prefixes harnesses keep, which a
 * `via: vm` key's variable could not take): `capabilities`, `scouts` and `defaultScout`, each optional.
 */
export function legacyScoutSchemas(reservedEnv: readonly string[]) {
  const capabilityKey = z.discriminatedUnion("via", [
    z.strictObject({ secret: name, via: z.literal("gateway") }),
    z.strictObject({ secret: name, via: z.literal("vm"), env: z.string().superRefine((value, ctx) => { const problem = envProblem(value, reservedEnv); if (problem) ctx.addIssue({ code: "custom", message: problem }); }) }),
  ]);
  const capabilityDefinitionSchema = z.strictObject({
    name,
    description: z.string().trim().max(1000).default(""),
    install: z.string().max(100_000).default(""),
    network: z.strictObject({ any: z.boolean().default(true), allow: list(endpoint) }).default({ any: true, allow: [] }),
    installHosts: list(endpoint).refine(entries => entries.every(entry => !entry.host.startsWith("*")), "Install hosts are exact hosts, without wildcards").optional(),
    keys: z.array(capabilityKey).max(32).default([]),
    owner: name.optional(),
  }).superRefine((capability, ctx) => {
    const ids = capability.keys.map(key => key.secret);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", path: ["keys"], message: "A secret is listed twice" });
    if (!capability.network.any && capability.network.allow.length === 0) ctx.addIssue({ code: "custom", path: ["network"], message: "Name at least one host, or choose Any" });
  });
  const capabilities = z.array(capabilityDefinitionSchema).superRefine((items, ctx) => {
    if (new Set(items.map(capability => capability.name)).size !== items.length) ctx.addIssue({ code: "custom", message: "Capability names must be unique within a workspace" });
  });
  return { capabilities, scouts: scoutsInput, defaultScout: z.unknown() };
}

/** A legacy capability as the reader gives it: only what `legacyScoutsOf` counts and names. */
interface ReadCapability { name: string; keys: ({ secret: string; via: "gateway" } | { secret: string; via: "vm"; env: string })[] }
/** A legacy scout as the reader gives it: its name and routine list, the rest left alone. */
interface ReadScout { name: string; routine?: string[] }

/**
 * What a workspace still holds of the legacy sections, as names and counts only (H7): capability, scout and secret
 * names, each checked by the schema against the name pattern; never a title, description, script, URL or file name.
 * Undefined when it holds none.
 */
export function legacyScoutsOf(read: { capabilities?: readonly ReadCapability[]; scouts?: readonly ReadScout[]; defaultScout?: unknown }): LegacyScouts | undefined {
  const { capabilities = [], scouts = [], defaultScout } = read;
  if (!capabilities.length && !scouts.length && defaultScout === undefined) return undefined;
  return {
    scouts: scouts.map((scout) => ({ name: scout.name, ...(scout.routine?.length ? { routine: [...scout.routine] } : {}) })),
    capabilities: capabilities.map((capability) => capability.name),
    vmKeys: capabilities.flatMap((capability) => capability.keys.flatMap((key) => (key.via === "vm" ? [{ capability: capability.name, secret: key.secret }] : []))),
    keys: capabilities.flatMap((capability) => capability.keys.map((key) => ({ capability: capability.name, secret: key.secret }))),
    defaultScout: defaultScout !== undefined,
  };
}

/** A legacy capability template: what config migrations 3, 8 and 9 compared a capability with. */
export interface LegacyTemplate { name: string; label: string; description: string; install: string; network: { any: boolean; allow: AllowEntry[] }; installHosts?: AllowEntry[] }

const NODE = "apt-get update -qq\napt-get install -y -qq curl ca-certificates\ncurl -fsSL https://deb.nodesource.com/setup_22.x | bash -\napt-get install -y -qq nodejs\n";
const APT: AllowEntry[] = [{ host: "deb.debian.org", port: 80 }, { host: "deb.debian.org", port: 443 }, { host: "download.docker.com", port: 443 }];
const NODE_HOSTS: AllowEntry[] = [...APT, { host: "deb.nodesource.com", port: 443 }];
const PLAYWRIGHT_HOSTS: AllowEntry[] = [{ host: "registry.npmjs.org", port: 443 }, { host: "cdn.playwright.dev", port: 443 }, { host: "storage.googleapis.com", port: 443 }, { host: "playwright.download.prss.microsoft.com", port: 443 }, { host: "playwright.azureedge.net", port: 443 }];

/** The browser template's install hosts as config migration 8 wrote them, before Google's storage: migration 9 adds it. */
export const LEGACY_BROWSER_INSTALL_HOSTS = ["deb.debian.org:80", "deb.debian.org", "download.docker.com", "deb.nodesource.com", "registry.npmjs.org", "cdn.playwright.dev", "playwright.download.prss.microsoft.com", "playwright.azureedge.net"];

/** What the browser and dev templates installed before Node came from NodeSource: rewritten by config migration 3. */
export const LEGACY_NODE_INSTALLS: Record<string, string> = {
  browser: "apt-get update -qq\napt-get install -y -qq nodejs npm\nnpm install -g playwright\nplaywright install --with-deps chromium\n",
  dev: "apt-get update -qq\napt-get install -y -qq git curl jq python3 python3-pip nodejs npm\n",
};

/** The capability templates as v0.28 shipped them, for the config migrations that rewrote capabilities made from them. */
export const CAPABILITY_TEMPLATES: readonly LegacyTemplate[] = [
  { name: "browser", label: "Browser (Playwright)", description: "A headless Chromium driven by Playwright: sites without an API, forms, tickets, screenshots.", install: `${NODE}npm install -g playwright\nplaywright install --with-deps chromium\n`, network: { any: true, allow: [] }, installHosts: [...NODE_HOSTS, ...PLAYWRIGHT_HOSTS] },
  { name: "media", label: "Media (yt-dlp, ffmpeg)", description: "Download video and audio with yt-dlp; convert and cut with ffmpeg.", install: "apt-get update -qq\napt-get install -y -qq ffmpeg python3-pip\npip install --break-system-packages -q yt-dlp\n", network: { any: true, allow: [] }, installHosts: [...APT, { host: "pypi.org", port: 443 }, { host: "files.pythonhosted.org", port: 443 }] },
  { name: "dev", label: "Developer tools", description: "git, Node.js, Python and the usual command-line tools, to clone and inspect repositories.", install: `${NODE}apt-get install -y -qq git jq python3 python3-pip\n`, network: { any: true, allow: [] }, installHosts: NODE_HOSTS },
  { name: "heroku-cli", label: "Heroku CLI", description: "The Heroku CLI: logs, config, releases, pg:psql. Give it a key with HEROKU_API_KEY.", install: "curl -fsSL https://cli-assets.heroku.com/install.sh | sh\n", network: { any: false, allow: [{ host: "api.heroku.com", port: 443 }, { host: "cli-assets.heroku.com", port: 443 }] } },
  { name: "psql", label: "PostgreSQL client", description: "psql for one database. Give it a connection string as a key (DATABASE_URL) and the database's host and port.", install: "apt-get update -qq\napt-get install -y -qq postgresql-client\n", network: { any: false, allow: [{ host: "db.example.com", port: 5432 }] }, installHosts: APT },
];

/** The General scout config migration 1 made of a workspace's default scout (v0.28's, as it was). */
export const GENERAL_SCOUT = {
  name: "general", title: "General", emoji: "🧭", instructions: "",
  description: "General-purpose assistant on the open internet: browse and buy on sites without an API, download media, inspect repositories, research. No keys of its own.",
  capabilities: ["browser", "media", "dev"],
};

/** The legacy sections of a workspace, by their field. */
const LEGACY_SECTIONS = ["capabilities", "scouts", "defaultScout"];

/**
 * `text` (a config as the YAML library writes it) with what an edit left as it was of the legacy sections of each
 * workspace (`LEGACY_SECTIONS`) put back as `previous` (the file before the edit) had it, byte for byte: the library
 * writes a hand-typed layout (a flow map, its spacing, a long line) in its own way. Whole lines are put back, a
 * section at once or, where the edit changed something in it (a routine list a deleted bot leaves), each entry and
 * field it left as it was; each only when what comes out still reads as `text` does, with the same comments.
 */
export function keepLegacyText(previous: string | undefined, text: string): string {
  if (!previous || previous === text) return text;
  const before = parseDocument(previous), after = parseDocument(text);
  if (before.errors.length || after.errors.length) return text;
  const houses = after.getIn(["houses"], true), was = before.getIn(["houses"], true);
  if (!isMap(houses) || !isMap(was)) return text;
  const spans: Span[] = [];
  for (const pair of houses.items) {
    const house = isScalar(pair.key) ? pair.key.value : undefined;
    const then = was.items.find((each) => isScalar(each.key) && each.key.value === house);
    if (typeof house !== "string" || !then || !isMap(then.value) || !isMap(pair.value) || then.value.flow || pair.value.flow) continue;
    keptPairs({ before, after, previous, text }, then.value, pair.value, LEGACY_SECTIONS, spans);
  }
  const expected = after.toJS(), comments = commentLines(text);
  let out = text;
  // From the end back, so the places of the spans still to come stay where they were; each one checked on its own.
  for (const span of spans.sort((a, b) => b.from - a.from)) {
    const next = out.slice(0, span.from) + span.source + out.slice(span.to);
    const read = parseDocument(next);
    if (!read.errors.length && isDeepStrictEqual(read.toJS(), expected) && isDeepStrictEqual(commentLines(next), comments)) out = next;
  }
  return out;
}

interface Span { from: number; to: number; source: string }
interface Texts { before: Document; after: Document; previous: string; text: string }

/** Of block maps `was` and `now`, the pairs (all, or those named `only`) to put back whole, or looked into where they differ. */
function keptPairs(texts: Texts, was: YAMLMap, now: YAMLMap, only: readonly string[] | undefined, spans: Span[]): void {
  for (const pair of now.items) {
    const key = isScalar(pair.key) ? pair.key.value : undefined;
    if (typeof key !== "string" || (only && !only.includes(key))) continue;
    const then = was.items.find((each) => isScalar(each.key) && each.key.value === key);
    if (!then || !isScalar(then.key) || !isScalar(pair.key) || !then.key.range || !pair.key.range || !isNode(then.value) || !isNode(pair.value) || !then.value.range || !pair.value.range) continue;
    if (isDeepStrictEqual(then.value.toJS(texts.before), pair.value.toJS(texts.after))) {
      const old = lines(texts.previous, then.key.range[0], then.value.range[1]), fresh = lines(texts.text, pair.key.range[0], pair.value.range[1]);
      spans.push({ ...fresh, source: texts.previous.slice(old.from, old.to) });
    } else keptInside(texts, then.value, pair.value, spans);
  }
}

/** Of two block collections that differ, what is the same in both, put back (a map's pairs, a list's items by place). */
function keptInside(texts: Texts, was: unknown, now: unknown, spans: Span[]): void {
  if (isMap(was) && isMap(now) && !was.flow && !now.flow) { keptPairs(texts, was, now, undefined, spans); return; }
  if (!isSeq(was) || !isSeq(now) || was.flow || now.flow || was.items.length !== now.items.length) return;
  now.items.forEach((item, index) => {
    const then = was.items[index];
    if (!isNode(then) || !isNode(item) || !then.range || !item.range) return;
    if (!isDeepStrictEqual(then.toJS(texts.before), item.toJS(texts.after))) { keptInside(texts, then, item, spans); return; }
    const old = lines(texts.previous, then.range[0], then.range[1]), fresh = lines(texts.text, item.range[0], item.range[1]);
    spans.push({ ...fresh, source: texts.previous.slice(old.from, old.to) });
  });
}

/** Text from `start` to `end` as whole lines: from the start of its first line to the end of its last. */
function lines(source: string, start: number, end: number): { from: number; to: number } {
  const from = source.lastIndexOf("\n", start - 1) + 1;
  const to = source[end - 1] === "\n" ? end : (source.indexOf("\n", end) + 1 || source.length);
  return { from, to };
}

/** A text's comment lines, sorted: putting text back loses or doubles none. */
const commentLines = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("#")).sort();
