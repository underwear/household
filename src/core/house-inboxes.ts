import { z } from "zod";
import type { House } from "./household";
import { houseFeatures } from "./house-features";

/** Poller credentials belong to the host config, never to a pet's environment. */
const endpoint = z.string().trim().max(2048).refine(value => {
  try { const u = new URL(value); return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password && !u.hash; } catch { return false; }
}, "Use an HTTP(S) URL without embedded credentials or fragment");
const headers = z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/), z.string().max(8192).refine(v => !/[\r\n]/.test(v))).refine(h => Object.keys(h).length <= 20 && !Object.keys(h).some(k => /^(host|content-length|connection|transfer-encoding)$/i.test(k)), "Up to 20 request headers; transport headers cannot be overridden");
const mail = {
  host: z.string().trim().min(1).max(253).regex(/^[a-zA-Z0-9.:-]+$/),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).max(320).refine(v => !/[\r\n\0]/.test(v)),
  password: z.string().min(1).max(8192).refine(v => !/[\r\n\0]/.test(v)),
  /** Omitted in older configs: implicit TLS. STARTTLS is required, never opportunistic. */
  security: z.enum(["tls", "starttls"]).optional(),
  tlsCertificate: z.string().trim().max(32768).regex(/^(?:-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+\s+-----END CERTIFICATE-----\s*)+$/, "Use PEM certificates only, never a private key").optional(),
};
export const pollSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("telegram-bot"), token: z.string().trim().max(256).regex(/^[1-9][0-9]*:[A-Za-z0-9_-]{20,}$/) }),
  z.strictObject({ kind: z.literal("rss"), url: endpoint, headers: headers.default({}) }),
  z.strictObject({ kind: z.literal("health"), url: endpoint, headers: headers.default({}), timeoutMs: z.number().int().min(100).max(60000).default(10000), failures: z.number().int().min(1).max(10).default(3), expectedStatus: z.number().int().min(200).max(599).default(200) }),
  z.strictObject({ kind: z.literal("json-watch"), url: endpoint, headers: headers.default({}), pointers: z.array(z.string().max(512).regex(/^(?:\/(?:[^~]|~[01])*)*$/)).max(30).refine(v => new Set(v).size === v.length).default([]) }),
  z.strictObject({ kind: z.literal("http"), url: endpoint, headers: headers.default({}) }),
  z.strictObject({ kind: z.literal("grafana"), url: endpoint, headers: headers.default({}) }),
  z.strictObject({ kind: z.literal("datadog"), url: endpoint, headers: headers.default({}), monitor: z.string().regex(/^[0-9]+$/) }),
  z.strictObject({ kind: z.literal("imap"), ...mail, mailbox: z.string().min(1).max(200).refine(v => !/[\r\n\0]/.test(v)).default("INBOX") }),
  z.strictObject({ kind: z.literal("pop3"), ...mail }),
]);
export const houseInboxSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
  title: z.string().trim().min(1).max(100),
  enabled: z.boolean().default(true),
  intervalSeconds: z.number().int().min(60).max(86400).default(300),
  channel: z.string().min(1).max(256),
  pets: z.array(z.string().min(1)).max(50).refine(v => new Set(v).size === v.length),
  /** Subscribers that only collect events in their inbox history: never woken by this inbox. */
  quiet: z.array(z.string().min(1)).max(50).refine(v => new Set(v).size === v.length).default([]),
  delivery: z.enum(["announce", "silent"]).default("announce"),
  initial: z.enum(["new", "latest"]).default("new"),
  source: pollSourceSchema,
}).refine(v => v.delivery !== "silent" || v.pets.length > 0, "Silent delivery needs at least one subscribed pet")
  .refine(v => v.quiet.every(pet => v.pets.includes(pet)), "Quiet pets must be subscribed");
/** A pet's own switches for one inbox (its page's Inboxes tab). */
export const inboxSubscriberSchema = z.strictObject({ subscribed: z.boolean(), quiet: z.boolean() });
export const houseInboxesSchema = z.array(houseInboxSchema).max(30).refine(v => new Set(v.map(i => i.name)).size === v.length, "Inbox names must be unique");
export type HouseInbox = z.infer<typeof houseInboxSchema>;
export type PollSource = HouseInbox["source"];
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
export interface InboxView {
  inbox: HouseInbox;
  status: Omit<InboxState, "cursor" | "seen" | "pending" | "fingerprint" | "notifications"> & { pendingCount: number; running: boolean };
}

/** A fixed, credential-free poller diagnostic safe to show in the owner UI. */
export class InboxPollError extends Error {}

/** Bot API has one update queue per bot, including across houses and rotated tokens. */
export function telegramInboxProblems(houses: House[]): string[] {
  const used = new Set(houses.flatMap(h => h.channels.filter(c => (c.kind === "telegram-private" || c.kind === "telegram-dm" || c.kind === "telegram-group" || c.kind === "telegram-plain-group")).map(c => c.token.split(":")[0])));
  const problems: string[] = [];
  for (const house of houses) for (const inbox of house.inboxes ?? []) {
    if (inbox.source.kind !== "telegram-bot") continue;
    const id = inbox.source.token.split(":")[0]!;
    if (used.has(id)) problems.push(`Inbox '${house.name}/${inbox.name}': Telegram bot is already used by a channel or another inbox. Use a dedicated bot.`);
    used.add(id);
  }
  return problems;
}

export const inboxHistoryQuery = z.strictObject({
  inbox: z.string().min(1).max(48).optional(),
  since: z.string().datetime({ offset: true }).optional(),
  until: z.string().datetime({ offset: true }).optional(),
  time: z.enum(["received", "occurred"]).default("received"),
  before: z.number().int().positive().safe().optional(),
  limit: z.number().int().min(1).max(50).default(10),
  query: z.string().trim().min(1).max(200).optional(),
}).refine(v => !v.since || !v.until || Date.parse(v.since) < Date.parse(v.until), "since must be before until");

/**
 * Whether a message an inbox queued for `pet` (its ref `house-inbox:<inbox>:<event>:<pet>`) is still for it: the
 * workspace has inboxes on, and the inbox is there, running, with the pet subscribed and not quiet. One it left, paused
 * or removed is not to come; a message of another shape is not an inbox's to judge.
 */
export function inboxStillFor(house: Pick<House, "inboxes" | "features">, pet: string, ref: string | undefined): boolean {
  // `<event>` may hold colons itself (a poller's own notices: `poller-status:<id>:failed`).
  const parts = ref?.split(":");
  if (!parts || parts.length < 4 || parts[0] !== "house-inbox" || parts.at(-1) !== pet) return true;
  const inbox = (house.inboxes ?? []).find(each => each.name === parts[1]);
  return houseFeatures(house).inboxes && !!inbox?.enabled && inbox.pets.includes(pet) && !inbox.quiet?.includes(pet);
}

/**
 * A path segment that may be a secret rather than a name: a Telegram bot token (`bot123:AAH…`), a UUID, or a long
 * token-like run (webhook and push tokens, ping ids). Shown as `…`.
 */
const secretSegment = (segment: string) => {
  const text = (() => { try { return decodeURIComponent(segment); } catch { return segment; } })();
  return text.includes(":") || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text) || /[A-Za-z0-9_-]{20,}/.test(text);
};

/** A URL's host and path with secret-looking segments masked, and whether any was. */
function safePath(text: string): { url: URL; path: string; masked: boolean } | undefined {
  try {
    const url = new URL(text);
    let masked = false;
    const path = url.pathname === "/" ? "" : url.pathname.split("/").map(segment => segment && secretSegment(segment) ? (masked = true, "…") : segment).join("/");
    return { url, path, masked };
  } catch { return undefined; }
}

/**
 * What an inbox watches, safe to show anywhere (a list, a channel post, a bot's event): a URL's host and path, with
 * any segment that looks like a token masked, never its query, fragment or credentials; a mailbox's user on its host;
 * a Telegram bot by its id (the part of its token before the colon). Undefined when the source says nothing usable.
 */
export function inboxTarget(source: { kind: string; url?: string; host?: string; username?: string; token?: string }): string | undefined {
  if (source.url) {
    const safe = safePath(source.url);
    return safe ? `${safe.url.host}${safe.path}`.slice(0, 200) : undefined;
  }
  if (source.host) return `${source.username ? `${source.username} on ` : ""}${source.host}`.slice(0, 200);
  if (source.token) return `bot ${source.token.split(":")[0]}`;
  return undefined;
}

/**
 * An inbox's address to link, safe to show: its URL without query, fragment or credentials; when a path segment looked
 * like a token, its site only.
 */
export function inboxLink(source: { url?: string }): string | undefined {
  const safe = source.url ? safePath(source.url) : undefined;
  if (!safe) return undefined;
  return safe.masked ? `${safe.url.origin}/` : `${safe.url.origin}${safe.url.pathname}`;
}

/** An inbox's name when its owner gives none: its kind, then what it watches (`Health check · api.example.com/ready`). */
export function defaultInboxTitle(label: string, source: Parameters<typeof inboxTarget>[0]): string {
  const target = inboxTarget(source);
  if (!target) return label;
  const named = `${label} · ${target}`;
  return named.length <= 100 ? named : `${label} · ${target.split("/")[0]}`.slice(0, 100);
}
