import { z } from "zod";
import type { House } from "./household";
import { inboxesSwitch } from "./house-features";
import type { CredentialView } from "./credentials";
import type { DescribedInboxSource } from "./plugin";
import { HouseholdError } from "./errors";
import { botReference } from "./names";
import { BOT_UPDATES_KIND } from "./inbox-kinds/telegram";
import { blankCredentials, credentialEntries, endpoint, INBOX_KIND, INBOX_KIND_FIELDS, knownInboxKind } from "./inbox-kinds";

/** Each kind's source: its `kind` and its own fields, as core describes the kind (`INBOX_KIND_FIELDS`), in that order. */
const F = INBOX_KIND_FIELDS;
export const pollSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal(BOT_UPDATES_KIND), ...F[BOT_UPDATES_KIND].shape }),
  z.strictObject({ kind: z.literal("rss"), ...F.rss.shape }),
  z.strictObject({ kind: z.literal("health"), ...F.health.shape }),
  z.strictObject({ kind: z.literal("json-watch"), ...F["json-watch"].shape }),
  z.strictObject({ kind: z.literal("http"), ...F.http.shape }),
  z.strictObject({ kind: z.literal("grafana"), ...F.grafana.shape }),
  z.strictObject({ kind: z.literal("datadog"), ...F.datadog.shape }),
  z.strictObject({ kind: z.literal("imap"), ...F.imap.shape }),
  z.strictObject({ kind: z.literal("pop3"), ...F.pop3.shape }),
]);
/** An inbox's envelope (core's), around its source. */
const envelopeOf = <S extends z.ZodType>(source: S) => z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
  title: z.string().trim().min(1).max(100),
  enabled: z.boolean().default(true),
  intervalSeconds: z.number().int().min(60).max(86400).default(300),
  channel: z.string().min(1).max(256),
  pets: z.array(botReference(z.string().min(1))).max(50).refine(v => new Set(v).size === v.length),
  /** Subscribers that only collect events in their inbox history: never woken by this inbox. */
  quiet: z.array(botReference(z.string().min(1))).max(50).refine(v => new Set(v).size === v.length).default([]),
  delivery: z.enum(["announce", "silent"]).default("announce"),
  initial: z.enum(["new", "latest"]).default("new"),
  source,
}).refine(v => v.delivery !== "silent" || v.pets.length > 0, "Silent delivery needs at least one subscribed bot")
  .refine(v => v.quiet.every(pet => v.pets.includes(pet)), "Quiet bots must be subscribed");
/** An inbox as the owner's API takes and shows one: of a kind household.yaml has always held (core's schemas). */
export const houseInboxSchema = envelopeOf(pollSourceSchema);

/**
 * A source of a kind core has never described (a plugin's own, P5.6, open item 3): kept as household.yaml has it, opaque,
 * whatever its provider is doing (its plugin off, not installed): its fields are its kind's to read, by its provider's
 * schema while that is on (core's seam: `sourceFor`); the inbox stays in the config, so nothing of it is retired.
 */
const pluginSourceSchema = z.looseObject({ kind: z.string().regex(INBOX_KIND, "an inbox source's kind is 3 to 32 lower-case letters, digits and dashes") });
/**
 * An inbox's source as household.yaml holds it: a kind it has always held, by core's schema of it (strict, its defaults
 * filled, its fields in its order: what its fingerprint is made of; its refusals as they always were); any other kind as
 * written (`pluginSourceSchema`). Typed as core's kinds: a source of another kind is read only where its kind is looked
 * up first (its description, its provider), and its owner's API edits only its envelope (P5.6).
 */
const configSourceSchema = z.unknown().transform((value, ctx): PollSource => {
  const kind = value && typeof value === "object" ? (value as { kind?: unknown }).kind : undefined;
  const opaque = typeof kind === "string" && !knownInboxKind(kind);
  const parsed = (opaque ? pluginSourceSchema : pollSourceSchema).safeParse(value);
  if (parsed.success) return parsed.data as PollSource;
  for (const issue of parsed.error.issues) ctx.addIssue({ code: "custom", message: issue.message, path: issue.path, input: value });
  return z.NEVER;
});
/** An inbox as household.yaml holds one (`configSourceSchema`): what the config reads and its edits write back. */
export const configInboxSchema = envelopeOf(configSourceSchema);
/** A pet's own switches for one inbox (its page's Inboxes tab). */
export const inboxSubscriberSchema = z.strictObject({ subscribed: z.boolean(), quiet: z.boolean() });
export const houseInboxesSchema = z.array(configInboxSchema).max(30).refine(v => new Set(v.map(i => i.name)).size === v.length, "Inbox names must be unique");
export type PollSource = z.infer<typeof pollSourceSchema>;
export type HouseInbox = z.infer<typeof houseInboxSchema>;
export const inboxMetadataSchema = z.record(z.string(), z.json()).refine(value => {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length) { const [node, depth] = stack.pop()!; if (depth > 8) return false; if (node && typeof node === "object") for (const child of Object.values(node)) stack.push([child, depth + 1]); }
  return new TextEncoder().encode(JSON.stringify(value)).length <= 16384;
}, "Metadata must be a JSON object up to 16 KiB and 8 levels deep");
export const inboxItemSchema = z.strictObject({
  id: z.string().min(1).max(512),
  title: z.string().max(300),
  text: z.string().max(16000),
  url: endpoint.optional(),
  metadata: inboxMetadataSchema.optional(),
  occurredAt: z.string().datetime({ offset: true }).optional(),
});
export type InboxItem = z.infer<typeof inboxItemSchema>;
export const pollResultSchema = z.strictObject({
  items: z.array(inboxItemSchema).max(50),
  cursor: z.string().max(1_000_000).optional(),
  baselineHandled: z.boolean().optional(),
});
export type PollResult = z.infer<typeof pollResultSchema>;
export interface InboxState {
  fingerprint: string;
  initialized: boolean;
  cursor?: string;
  seen: string[];
  pending: { item: InboxItem; channel: string; pets: string[]; delivery?: "announce" | "silent"; receivedAt?: string; posted?: boolean; delivered: string[] }[];
  recent: { id: string; title: string; at: string; status: "queued" | "delivered" }[];
  lastCheck?: string;
  lastSuccess?: string;
  nextCheck: number;
  error?: string;
  failures: number;
  problemSince?: string;
  incident?: string;
  notifications?: InboxState["pending"];
}
/**
 * An inbox as the API shows it. Its credentials are write-only: in `inbox` they are empty (a bot token, a password,
 * every header's value) and its URL is cut to what is safe to show (`inboxUrlView`); `credentials` describes the ones set, by where they are (`token`, `password`,
 * `header <name>`); and a form that leaves one empty keeps it (`keepInboxCredentials`).
 */
/**
 * How an inbox's owner destination stands (p5-design.md §3.6), as its page and `house inbox ls` show it: the class fixed
 * when it was saved (`adopted`: classified at the upgrade or after a hand edit, without the owner seeing it), unavailable
 * with the words of a save that would refuse it, or waiting for its address (its name did not resolve yet).
 */
export type InboxDestinationView =
  | { state: "classified"; class: "exact" | "loopback" | "public" | "local"; addresses: string[]; adopted?: true }
  | { state: "unavailable"; reason: string }
  | { state: "waiting" };

/** An inbox's destination in a line, in the owner's words. */
export function destinationWords(view: InboxDestinationView): string {
  if (view.state === "unavailable") return `unavailable: ${view.reason}`;
  if (view.state === "waiting") return "waiting for its address";
  const words = { exact: "that address only", loopback: "this computer only", public: "public addresses only", local: `your network, pinned to ${view.addresses.join(", ")}` }[view.class];
  return `reached at ${words}${view.adopted && view.class === "local" ? " (pinned at the upgrade: save it again if it moves)" : ""}`;
}

export interface InboxView {
  inbox: HouseInbox;
  /** Where its source is reached, as fixed when it was saved; none for a source that reaches no address the owner typed. */
  destination?: InboxDestinationView;
  /** What it watches, safe to show (`inboxTarget` of the saved source: a Telegram bot by its id too). */
  target: string | null;
  /** Its URL had parts that may be credentials (a token-like path segment, a query), shown as `…` (`inboxUrlView`). */
  urlHidden: boolean;
  credentials: Record<string, CredentialView>;
  /**
   * `waiting`: it waits for its messenger bot, still read by another reader of this Household (said once that has taken
   * a while). `paused`: its workspace is paused, and why: it is not checked until that is fixed. `off`: the Inboxes
   * plugin is off or not working, in the owner's words: nothing is checked; its settings and events are kept.
   * `unavailable`: its source can't be read now (no plugin on reads its kind, or its settings are not ones its kind
   * takes), in the owner's words: not checked; its counts, settings, pause and bots stay.
   */
  status: Omit<InboxState, "cursor" | "seen" | "pending" | "fingerprint" | "notifications"> & { pendingCount: number; running: boolean; waiting?: string; paused?: string; off?: string; unavailable?: string };
}

/**
 * A source's credentials, each by where it is (`token`, `password`, `header <name>`), and whether it is a bot's token
 * (high-entropy, of a known shape) rather than a password or a header's value, which may be anything (Basic credentials).
 */
export function sourceCredentials(source: PollSource, described: DescribedInboxSource | undefined = knownInboxKind(source.kind)): { at: string; value: string; token: boolean }[] {
  return described ? credentialEntries(described, source) : [];
}

/**
 * A source with its credentials emptied (the bot token, the password, each header's value; the header names stay), its
 * URL as shown. Of a kind no one describes now (its provider off), nothing but its kind: its fields are opaque.
 */
export function withoutCredentials(source: PollSource, described: DescribedInboxSource | undefined = knownInboxKind(source.kind)): PollSource {
  return described ? blankCredentials(described, source, (url) => inboxUrlView(url).url) : { kind: source.kind } as PollSource;
}

/** What an inbox edit that points a kept password elsewhere is refused with. */
export const INBOX_PASSWORD_MOVED = "Enter the password again: a kept password needs the same server, port, username and TLS settings";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const originOf = (url: unknown) => { try { return new URL(String(url).trim()).origin; } catch { return undefined; } };

/**
 * An inbox as a form sends it (unchecked JSON), with each credential it left empty taken from the saved source
 * `saved`, so a form never needs the value back. Only to where the saved one went: a password stays only for the
 * same server, port, username and TLS settings (mode, trusted certificate), a header's value only for the same origin (else it is asked for again, so a
 * changed address cannot carry it off); a bot token goes only to its messenger. Another kind of source keeps nothing.
 */
export function keepInboxCredentials(raw: unknown, saved: PollSource | undefined): unknown {
  if (!saved || !record(raw) || !record(raw.source) || raw.source.kind !== saved.kind) return raw;
  const source: Record<string, unknown> = { ...raw.source };
  const blank = (value: unknown) => value === undefined || value === "";
  if ("token" in saved) {
    if (blank(source.token)) source.token = saved.token;
  } else if ("password" in saved) {
    if (blank(source.password)) {
      // Trusted as it was too: another security mode or certificate of one's own could hand it to a lookalike server.
      const certificate = (value: unknown) => typeof value === "string" ? value.trim() : "";
      if (String(source.host ?? "").trim() !== saved.host || source.port !== saved.port || source.username !== saved.username
        || (source.security ?? "tls") !== (saved.security ?? "tls") || certificate(source.tlsCertificate) !== certificate(saved.tlsCertificate)) {
        throw new HouseholdError(INBOX_PASSWORD_MOVED);
      }
      source.password = saved.password;
    }
  } else {
    // Its URL as shown (hidden parts as `…`): the saved one, only exactly so; changed, the hidden parts are asked again.
    if (typeof source.url === "string" && source.url.includes("…")) {
      if (source.url.trim() !== inboxUrlView(saved.url).url) throw new HouseholdError(INBOX_URL_MOVED);
      source.url = saved.url;
    }
  }
  if (!("token" in saved) && !("password" in saved) && record(source.headers)) {
    const headers: Record<string, unknown> = { ...source.headers };
    for (const [name, value] of Object.entries(headers)) {
      const old = Object.entries(saved.headers).find(([each]) => each.toLowerCase() === name.trim().toLowerCase())?.[1];
      if (!blank(value) || !old) continue;
      if (originOf(source.url) !== originOf(saved.url)) throw new HouseholdError(`Enter the value of header ${name} again: a kept value needs the same server`);
      headers[name] = old;
    }
    source.headers = headers;
  }
  return { ...raw, source };
}

/** A fixed, credential-free poller diagnostic safe to show in the owner UI. */
export class InboxPollError extends Error {}

/**
 * Bot API has one update queue per bot, including across houses and rotated tokens: an inbox on a bot a channel or an
 * earlier inbox reads, one each (the inbox's house, and the bot's id): as the owner is told it (`message`) and as it
 * pauses that house (`reason`: by the inbox's place, no value of the config).
 */
export function inboxBotFindings(houses: House[]): { house: string; bot: string; message: string; reason: string }[] {
  // Telegram's channels' bots, also those of a channel this build cannot read now because Telegram's plugin is off or
  // missing (`kind`, `plugin`): its token is then what the file holds there, and its bot that token's id all the same,
  // as the plugin will read it once on. One whose fields its kind refused runs no bot.
  // plugin-ids: the Telegram inbox source stays core's until step 5 (P5.7): it weighs Telegram's channels' bots
  const theirKinds = new Set(["telegram-private", "telegram-dm", "telegram-group", "telegram-plain-group"]);
  const used = new Set(houses.flatMap(h => h.channels.filter(c => (!c.unavailable || c.unavailable.cause !== "fields") && theirKinds.has(c.kind)).map(c => c.token.split(":")[0])));
  const found: { house: string; bot: string; message: string; reason: string }[] = [];
  for (const house of houses) for (const [index, inbox] of (house.inboxes ?? []).entries()) {
    if (inbox.source.kind !== "telegram-bot") continue;
    const id = inbox.source.token.split(":")[0]!;
    if (used.has(id)) found.push({ house: house.name, bot: id, message: `Inbox '${house.name}/${inbox.name}': Telegram bot is already used by a channel or another inbox. Use a dedicated bot.`, reason: `inbox ${index + 1} reads a bot a channel or another inbox already reads` });
    used.add(id);
  }
  return found;
}

/** `inboxBotFindings`, as the owner is told them. */
export const telegramInboxProblems = (houses: House[]): string[] => inboxBotFindings(houses).map(({ message }) => message);

export const inboxHistoryQuery = z.strictObject({
  inbox: z.string().min(1).max(48).optional(),
  since: z.string().datetime({ offset: true }).optional(),
  until: z.string().datetime({ offset: true }).optional(),
  time: z.enum(["received", "occurred"]).default("received"),
  before: z.number().int().positive().safe().optional(),
  limit: z.number().int().min(1).max(50).default(10),
  query: z.string().trim().min(1).max(200).optional(),
}).refine(v => !v.since || !v.until || Date.parse(v.since) < Date.parse(v.until), "since must be before until");

/** The inbox a message an inbox queued for a bot came from (its ref `house-inbox:<inbox>:<event>:<pet>`); none for another. */
export function inboxOfQueued(ref: string | undefined): string | undefined {
  const parts = ref?.split(":");
  return parts && parts.length >= 4 && parts[0] === "house-inbox" ? parts[1] : undefined;
}

/**
 * Whether an inbox event queued for a bot is of an incarnation of its inbox that is no longer live (`live`: the
 * inbox's live generation now): never given then. One with no generation (queued before generations were kept, or by
 * an older Household after a downgrade) is judged by the old rules alone: its inbox's id and subscription
 * (`inboxStillFor`), as v0.24 judges it.
 */
export function queuedInboxGone(message: { origin: string; ref?: string; inboxGeneration?: number }, live: (inbox: string) => number | undefined): boolean {
  const inbox = message.origin === "inbox" ? inboxOfQueued(message.ref) : undefined;
  return inbox !== undefined && message.inboxGeneration !== undefined && live(inbox) !== message.inboxGeneration;
}

/**
 * Whether a message an inbox queued for `pet` (its ref `house-inbox:<inbox>:<event>:<pet>`) is still for it: the
 * workspace has inboxes on (core's own reader, `inboxesSwitch`), and the inbox is there, running, with the pet subscribed
 * and not quiet. One it left, paused or removed is not to come; a message of another shape is not an inbox's to judge.
 */
export function inboxStillFor(house: Pick<House, "inboxes" | "features">, pet: string, ref: string | undefined): boolean {
  // `<event>` may hold colons itself (a poller's own notices: `poller-status:<id>:failed`).
  const parts = ref?.split(":");
  if (!parts || parts.length < 4 || parts[0] !== "house-inbox" || parts.at(-1) !== pet) return true;
  const inbox = (house.inboxes ?? []).find(each => each.name === parts[1]);
  return inboxesSwitch(house) && !!inbox?.enabled && inbox.pets.includes(pet) && !inbox.quiet?.includes(pet);
}

/**
 * A path segment shaped like a token: a Telegram bot token (`bot123:AAH…`), a UUID, or a long token-like run (webhook
 * and push tokens, ping ids).
 */
const tokenSegment = (segment: string) => {
  const text = (() => { try { return decodeURIComponent(segment); } catch { return segment; } })();
  return text.includes(":") || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text) || /[A-Za-z0-9_-]{20,}/.test(text);
};

/**
 * An inbox's URL as its owner's admin shows it: its scheme and host, everything after the host as `…` (each path
 * segment, each query value; its names stay), never its user, password or fragment. `target`: its host and path so (what
 * the owner's list names it by). `hidden`: anything was. An edit that gives it back exactly as shown keeps the hidden
 * parts (`keepInboxCredentials`). Bots get none of it.
 */
export function inboxUrlView(text: string): { url: string; target: string; hidden: boolean } {
  let url: URL;
  try { url = new URL(text); } catch { return { url: "", target: "", hidden: true }; }
  const segments = url.pathname.split("/").slice(1);
  const path = segments.every((segment) => segment === "") ? url.pathname : `/${segments.map((segment) => (segment ? "…" : segment)).join("/")}`;
  const query = url.search ? `?${url.search.slice(1).split("&").map((pair) => { const at = pair.indexOf("="); return at < 0 ? "…" : `${pair.slice(0, at)}=…`; }).join("&")}` : "";
  const hidden = path !== url.pathname || !!url.search || !!url.hash || !!url.username || !!url.password;
  return { url: `${url.protocol}//${url.host}${path}${query}`, target: `${url.host}${path === "/" ? "" : path}`, hidden };
}

/**
 * What may follow a URL or path unit for it to be the unit: anything but what continues a word (`.` only before a
 * word character) or a path (`/` before a path character), so a trailing `.`, `)`, `,`, `]` or `/` ends it, and
 * `site.com/blog` never eats `site.com/blog/my-post` (a page the source publishes under it), `/feed` never `/feedback`.
 * An API base (its source requests under it, `…/api/v2/alerts`) also ends before a path (`AFTER_BASE`).
 */
const AFTER_URL = String.raw`(?![\w%~+-]|\.\w|/[\w%~+.-])`;
const AFTER_PATH = AFTER_URL;
const AFTER_BASE = String.raw`(?![\w%~+-]|\.\w)`;
/**
 * What a query pair must stand between: a standalone mention, or what is left of its own URL once a part before it
 * was masked (`]`), never another path's query (`/list?page=1`); and its end (a sentence's too: `?key=v.`).
 */
const BEFORE_QUERY = String.raw`(?<=^|[\s"'<>(,&\]])`;
const AFTER_QUERY = String.raw`(?=$|[&#\s"'<>),.;!])`;

/**
 * A unit as text may carry it: as is, percent-encoded (`encodeURIComponent`), with only its slashes encoded
 * (`feeds%2Fsecret`, as a query value carries a path) and JSON-escaped (`\/`).
 */
const encodings = (unit: string) => [...new Set([unit, encodeURIComponent(unit), unit.replace(/\//g, "%2F"), unit.replace(/\//g, "%2f"), unit.replace(/\//g, "\\/")])];

/**
 * What a source's answer may echo of its own URL (a title quoting its address, an error, an item's link), masked once
 * as it comes in. `values`: masked wherever they appear, at any length: its user and password (`user:pass@`), its
 * fragment, its token-shaped path segments and query values. `bounded`: masked only as units with their delimiters, in every encoding
 * (`encodings`), so a short one never eats ordinary text: the whole URL (as entered, normalized, without its scheme,
 * without its user, without its query), its whole path with its query and without (also without the leading `/` when
 * that leaves more than one word), its query (`?…`), each query pair `key=value`, and each query value after an `=`.
 * `base`: an API base (its source requests under it): its units go on through a path too.
 */
export interface UrlUnits { values: string[]; bounded: { unit: string; pattern: string; query: boolean }[] }
export function inboxUrlUnits(text: string, base = false): UrlUnits {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return { values: [], bounded: [] }; }
  const decoded = (part: string) => { try { return [...new Set([part, decodeURIComponent(part.replace(/\+/g, " "))])]; } catch { return [part]; } };
  const escape = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const scheme = `${url.protocol}//`, entered = text.trim();
  const userinfo = url.username || url.password ? `${url.username}${url.password ? `:${url.password}` : ""}@` : "";
  // Token-shaped query values too (`access_token=ghp_…`): wherever they appear, a link of another site included.
  const queryValues = [...url.searchParams.values()].filter((value) => tokenSegment(value));
  const values = [userinfo, url.hash, ...url.pathname.split("/").filter((segment) => segment && tokenSegment(segment)), ...queryValues].filter(Boolean).flatMap(decoded);
  // The URL with and without its scheme, with and without its user (an error names the request it made).
  const bare = `${url.host}${url.pathname}${url.search}`;
  // Without its query too (`site.com/blog`, as a source names itself or links back to itself).
  const unqueried = url.pathname !== "/" ? [`${url.origin}${url.pathname}`, `${url.host}${url.pathname}`] : [];
  const urls = [entered, url.href, url.href.slice(scheme.length), entered.startsWith(scheme) ? entered.slice(scheme.length) : "", `${url.origin}${url.pathname}${url.search}`, bare, ...unqueried].filter(Boolean).flatMap(decoded);
  // Its path with its query, and without: without its leading `/` only when that still holds one (`feeds/secret`): one word alone (`health`) is no unit.
  const whole = url.pathname === "/" && !url.search ? [] : [...new Set([`${url.pathname}${url.search}`, ...(url.pathname !== "/" ? [url.pathname] : [])])];
  const paths = [...whole, ...whole.filter((path) => path.slice(1).includes("/")).map((path) => path.slice(1))].flatMap(decoded);
  const pairs = url.search ? url.search.slice(1).split("&").filter((pair) => pair.includes("=")).flatMap(decoded) : [];
  const query = url.search ? decoded(url.search) : [];
  // Its query's values that could be secrets (6 characters or more, neither all digits nor all letters: `u=a8f3k2m9`,
  // not `lang=en`, `page=1`), wherever a query carries them (`=a8f3k2m9`, another path's link included). The others
  // stay masked as their own pair; a credential-named one goes anywhere, at any length (`maskCredentialQueries`).
  const assigned = [...url.searchParams.values()].filter((value) => value.length >= 6 && !/^\d+$/.test(value) && !/^\p{L}+$/u.test(value)).flatMap(decoded);
  // A credential-named one's value (`key=ab9`), at any length, even alone (`your key is ab9`): as a whole token, so a
  // short one never garbles a word (`abba`).
  // Not a word of a switch (`auth=true`): masked as its own pair only, or every "true" would go.
  const credentials = [...url.searchParams.entries()].filter(([name, value]) => value && CREDENTIAL_NAME.test(name) && !/^(?:true|false|yes|no|on|off)$/i.test(value)).map(([, value]) => value).flatMap(decoded);
  // An encoded form goes on encoded (`%20(`): a `%` after it does not continue it.
  const forms = (units: string[], before: string, after: string, query: boolean) =>
    [...new Set(units)].flatMap((unit) => encodings(unit).map((form) => ({ unit: form, pattern: `${before}${escape(form)}${form === unit ? after : after.replace("%", "")}`, query })));
  const after = base ? AFTER_BASE : AFTER_URL;
  const bounded = [...forms(credentials, String.raw`(?<!\w)`, String.raw`(?!\w)`, true), ...forms(urls, "", after, false), ...forms(paths, "", base ? AFTER_BASE : AFTER_PATH, false), ...forms(query, BEFORE_QUERY, AFTER_QUERY, true), ...forms(pairs, BEFORE_QUERY, AFTER_QUERY, true), ...forms(assigned, "(?<==)", AFTER_QUERY, true)];
  return { values: [...new Set(values)], bounded };
}

/**
 * Whether a whole value is shaped as a credential, for the web chat (which masks credentials only): 16 characters or
 * more of letters, digits and `-_.~/=` only, with a part (between `-`, `_`, `.`, `/`) of 8 or more that mixes letters
 * and digits (`ghp_<…>`, `sk_live_<…>`, a UUID's `123e4567`, a JWT, `AKIA…`, hex), and no date or timestamp in it.
 * Never a setting or a timestamp (`UTC+01:00`, `2024-01-01T00:00:00Z`, `20240101T000000Z`, `when:24h`,
 * `application/vnd.github.v3+json`) or a slug whose mixed parts are short (`k8s-at-home-charts`, `whisper-large-v3`,
 * `Llama-3.1-8B-Instruct`, `release-2024.01.05-rc1`). With a colon only as Pinboard's `user:HEX`, never a digest
 * (`sha256:<hex>`).
 */
export function credentialShaped(value: string): boolean {
  const pinboard = /^([A-Za-z0-9_.-]+):[A-Fa-f0-9]{16,}$/.exec(value);
  if (pinboard) return !/^(?:sha\d*|sha3-?\d*|md5|blake\d*\w*|crc32|xxh\d*)$/i.test(pinboard[1]!);
  return /^[A-Za-z0-9\-_.~/=]{16,}$/.test(value) && !/\d{4}-\d{2}-\d{2}|\d{8}T\d{4,6}/.test(value)
    && value.split(/[-_./]/).some((part) => part.length >= 8 && /[A-Za-z]/.test(part) && /\d/.test(part));
}

/** The words of a name: `X-Api-Key` → x api key, `accessToken` → access token, `feed_token` → feed token. */
const nameWords = (name: string) => name.trim().replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** A word that says credential whatever its neighbours (`id_token`, `X-User-Token`, `login_token` too). */
const STRONG_WORD = /^(?:authorization|authentication|oauth|cookie|jwt|assertion|sig|signature|pat|pin|otp|credentials?|pass(?:word|wd|code|phrase)?|pwd|secret|token|sessionid|appid|[a-z]*(?:token|secret)|(?:x?api|access|secret|private|auth|client|subscription|app|user)key)$/;
/** What makes `key` a credential when it comes right after: `X-Api-Key`, `user_key`, `subscription-key` (never `sort_key`, `primary_key`, `X-Cache-Key`). */
const KEY_QUALIFIER = /^(?:x?api|access|secret|private|auth|client|subscription|app|user)$/;
/** A word that says credential unless a setting word stands beside it (`X-Auth-Email`, `X-Session-Timezone`). */
const WEAK_WORD = /^(?:auth|session)$/;
/** A word that makes a name a setting beside a weak word. */
const SETTING_WORD = /^(?:email|mail|timezone|tz|user|username|login|name|type|date|time|expires|expiry|version|lang|locale|region|url|uri|mode|sort|order|format|length|count|limit|field)$/;

/**
 * Whether a header's or a query parameter's name says it carries a credential, by its words (`nameWords`):
 * - a strong word anywhere (`STRONG_WORD`: `Authorization`, `accessToken`, `clientSecret`, `id_token`, `pwd`, `apikey`);
 * - `key` right after a qualifier (`KEY_QUALIFIER`: `X-Api-Key`, `user_key`), or `key` alone;
 * - `session` with `id` (`session_id`, `X-Session-Id`), `app` with `id` (`app_id`);
 * - `auth` or `session` with no setting word beside it (never `X-Auth-Email`, `X-Session-Timezone`);
 * - `code` or `pw` as the whole name (an OAuth code, a password), never as a part (`country_code`).
 */
export function credentialName(name: string): boolean {
  const words = nameWords(name), whole = words.join("");
  if (words.length === 1 && /^(?:code|pw|key)$/.test(whole)) return true;
  if (words.some((word) => STRONG_WORD.test(word))) return true;
  if (words.some((word, at) => at > 0 && ((word === "key" && KEY_QUALIFIER.test(words[at - 1]!)) || (word === "id" && /^(?:session|app)$/.test(words[at - 1]!))))) return true;
  return words.some((word) => WEAK_WORD.test(word)) && !words.some((word) => SETTING_WORD.test(word));
}

/**
 * The credentials of an inbox's URL, and nothing else of it (for the web chat, which masks only credentials): its
 * password and `user:password`, and its user name only when shaped as a credential (`https://ghp_…@`; a handle is
 * not); the values of query parameters whose names say credential (`credentialName`; not a switch such as
 * `auth=true`); and query values and path segments shaped as a credential (`credentialShaped`: `?feed=<hex>`).
 * Never a host, a slug, a fragment, a setting or a timestamp. Each as written and decoded.
 */
export function inboxUrlCredentials(text: string): string[] {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return []; }
  const decode = (part: string) => { try { return decodeURIComponent(part.replace(/\+/g, " ")); } catch { return part; } };
  const user = [...(url.password ? [url.password, `${url.username}:${url.password}`] : []), ...(credentialShaped(decode(url.username)) ? [url.username] : [])];
  const queries = [...url.searchParams.entries()]
    .filter(([name, value]) => value && ((credentialName(name) && !/^(?:true|false|yes|no|on|off)$/i.test(value)) || credentialShaped(value)))
    .map(([, value]) => value);
  const segments = url.pathname.split("/").filter((segment) => segment && credentialShaped(decode(segment)));
  return [...new Set([...user, ...segments].flatMap((part) => [part, decode(part)]).concat(queries))].filter(Boolean);
}

/** `text` with a source's URL units masked (`inboxUrlUnits`): the URL and path units first (longest first), then its query pairs. */
export function maskUrlUnits(text: string, units: UrlUnits, marker: string): string {
  let result = text;
  for (const { pattern } of [...units.bounded].sort((a, b) => Number(a.query) - Number(b.query) || b.unit.length - a.unit.length)) result = result.replace(new RegExp(pattern, "g"), marker);
  return result;
}

/** What an inbox edit that changes a URL with hidden parts, yet leaves them hidden, is refused with. */
export const INBOX_URL_MOVED = "Enter the URL again: its hidden parts are kept only for the same address";

/**
 * What an inbox watches, as its owner's admin shows it (never a bot): a URL by its projection (`inboxUrlView`); a
 * mailbox's user on its host; a Telegram bot by its id (the part of its token before the colon). Undefined when the
 * source says nothing usable.
 */
export function inboxTarget(source: { kind: string; url?: unknown; host?: unknown; username?: unknown; token?: unknown }): string | undefined {
  // A source of a kind core never described is shown by its kind alone: what its fields mean is its kind's.
  if (!knownInboxKind(source.kind)) return undefined;
  if (typeof source.url === "string" && source.url) return inboxUrlView(source.url).target.slice(0, 200) || undefined;
  if (typeof source.host === "string" && source.host) return `${typeof source.username === "string" && source.username ? `${source.username} on ` : ""}${source.host}`.slice(0, 200);
  if (typeof source.token === "string" && source.token) return `bot ${source.token.split(":")[0]}`;
  return undefined;
}

/** What each kind of source is called in an inbox's default name (`defaultInboxTitle`), in users' words; a messenger's bot: "Bot updates". */
export const INBOX_KIND_NAMES: Readonly<Partial<Record<PollSource["kind"], string>>> = {
  rss: "RSS feed", health: "Health check", "json-watch": "JSON watcher", grafana: "Grafana alerts", datadog: "Datadog monitor",
  http: "HTTP source", imap: "Mailbox", pop3: "Mailbox",
};

/**
 * An inbox's name when its owner gives none: its kind and the first number no other name `taken` has (`RSS feed 1`,
 * `Health check 2`). Never made of what it watches: bots see an inbox's name, never its address.
 */
export function defaultInboxTitle(kind: PollSource["kind"], taken: Iterable<string> = []): string {
  const names = new Set(taken), kindName = INBOX_KIND_NAMES[kind] ?? "Bot updates";
  for (let n = 1; ; n++) if (!names.has(`${kindName} ${n}`)) return `${kindName} ${n}`;
}

/**
 * Whether an inbox's name or id carries its address or the account it watches: its host (without a port), its path
 * (of more than one word), a mailbox's server, or its user as a whole address (`alice@corp.com`; a bare `alice` is
 * someone's name, not a secret), compared word by word (`My feed (example.com)`, `rss-atom-example-com-feeds-1a2b3c`),
 * never a single word inside another. Such a name or id is
 * refused by the API (bots see both) and rewritten by the upgrade; a hand edit of household.yaml is not refused as
 * it is loaded (that would stop Household): the API and the upgrade's migration keep it out.
 */
export function namesAddress(text: string, source: PollSource): boolean {
  const words = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const named = `-${words(text)}-`;
  // A path of one word (`/feed`) or a bare user name alone says nothing: a name may well say `feed` or `Alice`.
  const parts: string[] = [];
  if ("url" in source) {
    try { const url = new URL(source.url); parts.push(url.hostname, url.pathname.slice(1).includes("/") ? url.pathname : ""); } catch { return false; }
  }
  if ("host" in source) parts.push(source.host, source.username.includes("@") ? source.username : "");
  return parts.map(words).filter(Boolean).some((part) => named.includes(`-${part}-`));
}

/** A query parameter's name that says it holds a credential (as a log's `redactSecrets` knows them). */
const CREDENTIAL_NAMES = String.raw`(?:access_token|refresh_token|id_token|client_secret|api_?key|apikey|token|key|auth|secret|pass(?:word|code)?|pin|otp|sig(?:nature)?|code)`;
const CREDENTIAL_NAME = new RegExp(`^${CREDENTIAL_NAMES}$`, "i");
const CREDENTIAL_QUERY = new RegExp(String.raw`([?&#;]${CREDENTIAL_NAMES}=)[^&#;\s"'<>]+`, "gi");

/** `text` with the value of every query parameter named as a credential masked (`?key=…`, `&access_token=…`), any URL's. */
export function maskCredentialQueries(text: string, marker: string): string {
  return text.replace(CREDENTIAL_QUERY, (_match, name: string) => `${name}${marker}`);
}
