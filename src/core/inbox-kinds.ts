import { z, type ZodType } from "zod";
import type { DescribedInboxSource } from "./plugin";
import { BOT_UPDATES_KIND, BOT_UPDATES_SOURCE, botUpdatesFields } from "./inbox-kinds/telegram";

/*
 * Inbox source kinds as core describes them (p5-design.md §3.7 a): an inbox's envelope (`houseInboxSchema`) is core's,
 * and the rest of its `source` is its kind's, described in one closed form whoever provides the kind: its fields
 * (strict), where its credentials are (written once, never shown back), the owner destination it reaches, the field
 * naming a messenger's bot, and how core fingerprints it. In this version core describes every kind there is; a plugin
 * describes its own kinds the same way (`Described.inboxSources`). Pure: the hashing is the app's (`inboxFingerprint`).
 */

/** Poller credentials belong to the host config, never to a pet's environment. */
export const endpoint = z.string().trim().max(2048).refine(value => {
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
/** A source's URL (bots never get it, nor anything made of it) and the headers its requests carry. */
const url = { url: endpoint, headers: headers.default({}) };

/** Each kind's own fields, as household.yaml holds them beside `kind` (strict): what its described schema is. */
export const INBOX_KIND_FIELDS = {
  [BOT_UPDATES_KIND]: botUpdatesFields,
  rss: z.strictObject({ ...url }),
  health: z.strictObject({ ...url, timeoutMs: z.number().int().min(100).max(60000).default(10000), failures: z.number().int().min(1).max(10).default(3), expectedStatus: z.number().int().min(200).max(599).default(200) }),
  "json-watch": z.strictObject({ ...url, pointers: z.array(z.string().max(512).regex(/^(?:\/(?:[^~]|~[01])*)*$/)).max(30).refine(v => new Set(v).size === v.length).default([]) }),
  http: z.strictObject({ ...url }),
  grafana: z.strictObject({ ...url }),
  datadog: z.strictObject({ ...url, monitor: z.string().regex(/^[0-9]+$/) }),
  imap: z.strictObject({ ...mail, mailbox: z.string().min(1).max(200).refine(v => !/[\r\n\0]/.test(v)).default("INBOX") }),
  pop3: z.strictObject({ ...mail }),
};
export type CoreInboxKind = keyof typeof INBOX_KIND_FIELDS;

/** A kind's name: lower case, as a source's `kind` says it in household.yaml. */
export const INBOX_KIND = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

const urlKind = (kind: CoreInboxKind, label: string, base = false): DescribedInboxSource => ({
  kind, label, schema: INBOX_KIND_FIELDS[kind], credentials: ["headers.*"], destination: { url: "url", ...(base ? { base: true } : {}) }, identity: { omit: ["headers"] },
});
const mailKind = (kind: CoreInboxKind): DescribedInboxSource => ({
  kind, label: "Mailbox", schema: INBOX_KIND_FIELDS[kind], credentials: ["password"], destination: { host: "host", port: "port" }, identity: { omit: ["password", "security", "tlsCertificate"] },
});

/**
 * Every kind household.yaml has held, in the order its schema lists them, as core has always described them: what core
 * keeps knowing of each whoever reads it now (P5.6): its fields (the config's strict schema), its credentials (what is
 * masked and redacted, never shown back), its owner destination (classified at its save) and its identity. Their
 * fingerprints are what Household computed before kinds were described (`sourceIdentity`), byte for byte: a source minus
 * its credentials and its TLS settings, a Telegram bot by its id; so a kind whose provider is off keeps its fingerprint,
 * and what is kept of its inboxes is never reset.
 */
export const KNOWN_INBOX_KINDS: readonly DescribedInboxSource[] = [
  // A messenger's API, never an address the owner typed: no destination.
  BOT_UPDATES_SOURCE,
  urlKind("rss", "RSS feed"),
  urlKind("health", "Health check"),
  urlKind("json-watch", "JSON watcher"),
  urlKind("http", "HTTP source"),
  // An API base: its source requests under it, so what it echoes of those requests is masked through a path too.
  urlKind("grafana", "Grafana alerts", true),
  urlKind("datadog", "Datadog monitor", true),
  mailKind("imap"),
  mailKind("pop3"),
];

/**
 * The kinds core still reads itself (provides): none since P5.9. The http family (rss, health, json-watch, http, grafana,
 * datadog) is plugin Inboxes' since P5.6, a Telegram bot's updates plugin Telegram's since P5.7, mailboxes (imap, pop3)
 * plugin Mail's since P5.9, each reserved for its plugin (`LegacyGrant.inboxSources`). Core keeps describing them all
 * (`KNOWN_INBOX_KINDS`), whoever reads them.
 */
export const CORE_INBOX_KINDS: readonly DescribedInboxSource[] = [];

/** The kind core reads itself under `kind`, if any (`CORE_INBOX_KINDS`): no plugin may provide it. */
export const coreInboxKind = (kind: string): DescribedInboxSource | undefined => CORE_INBOX_KINDS.find((each) => each.kind === kind);

/** Core's own description of `kind`, one household.yaml has held (`KNOWN_INBOX_KINDS`), whoever reads it now. */
export const knownInboxKind = (kind: string): DescribedInboxSource | undefined => KNOWN_INBOX_KINDS.find((each) => each.kind === kind);

/** A source as the seam reads it, whoever describes its kind: its `kind`, and its own fields. */
export type SourceFields = { kind: string } & Record<string, unknown>;

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What core fingerprints a source by (the app hashes it: `inboxFingerprint`), in the two closed forms a kind declares:
 * `{omit}`, the source as parsed without those fields, in its order; `{botOf}`, its kind and the part of that field
 * before its first `:` (a Telegram bot's id). Byte for byte what Household hashed before (`sourceIdentity`).
 */
export function fingerprintInput(described: Pick<DescribedInboxSource, "identity">, source: SourceFields): unknown {
  const identity = described.identity;
  if ("botOf" in identity) return { kind: source.kind, bot: String(source[identity.botOf] ?? "").split(":")[0] };
  const omitted = new Set(identity.omit);
  return Object.fromEntries(Object.entries(source).filter(([key]) => !omitted.has(key)));
}

/** A credential of a source: where it is (`token`, `password`, `header <name>`), its value, and whether it is a messenger bot's token. */
export interface CredentialEntry { at: string; value: string; token: boolean }

/** `headers.*` as the owner reads where a value is: `header <name>`; any other map's `<map> <name>`. */
const mapLabel = (map: string, name: string) => `${map === "headers" ? "header" : map} ${name}`;

/**
 * A source's credentials, each by where it is, from its kind's described paths: a field (`token`, `password`), or
 * every non-empty value of a map (`headers.*`). `token`: a messenger bot's credential (high-entropy, of a known shape),
 * not a password or a header's value, which may be anything.
 */
export function credentialEntries(described: Pick<DescribedInboxSource, "credentials" | "messengerBot">, source: SourceFields): CredentialEntry[] {
  return described.credentials.flatMap((path): CredentialEntry[] => {
    if (path.endsWith(".*")) {
      const map = source[path.slice(0, -2)];
      return record(map) ? Object.entries(map).filter(([, value]) => typeof value === "string" && value !== "").map(([name, value]) => ({ at: mapLabel(path.slice(0, -2), name), value: value as string, token: false })) : [];
    }
    const value = source[path];
    return typeof value === "string" ? [{ at: path, value, token: path === described.messengerBot }] : [];
  });
}

/**
 * A source with its credentials emptied (each field, each map's values; a map's names stay), and its URL destination
 * cut to what may be shown (`view`, `inboxUrlView`'s): what the owner's API gives back.
 */
export function blankCredentials<T extends SourceFields>(described: Pick<DescribedInboxSource, "credentials" | "destination">, source: T, view: (url: string) => string): T {
  const out: Record<string, unknown> = { ...source };
  const destination = described.destination;
  if (destination && "url" in destination && typeof out[destination.url] === "string") out[destination.url] = view(out[destination.url] as string);
  for (const path of described.credentials) {
    if (path.endsWith(".*")) {
      const map = out[path.slice(0, -2)];
      if (record(map)) out[path.slice(0, -2)] = Object.fromEntries(Object.keys(map).map((name) => [name, ""]));
    } else if (path in out) out[path] = "";
  }
  return out as T;
}

/**
 * Where a source reaches, as the owner typed it: its URL (scheme, host and port: `urlDestination` reads them), or a
 * host and a port; none for a kind with no owner destination (a messenger's API).
 */
export function destinationOf(described: Pick<DescribedInboxSource, "destination">, source: SourceFields): { url: string } | { host: string; port: number } | undefined {
  const destination = described.destination;
  if (!destination) return undefined;
  if ("url" in destination) {
    const value = source[destination.url];
    return typeof value === "string" ? { url: value } : undefined;
  }
  const host = source[destination.host], port = source[destination.port];
  return typeof host === "string" && typeof port === "number" ? { host, port } : undefined;
}

/**
 * Why a kind as a plugin describes it is no description core can use (as the owner reads it), or undefined: its name,
 * label, schema, credential paths, destination and identity, each in its closed form, every path a single field name.
 */
export function describedInboxProblem(given: unknown): string | undefined {
  if (!record(given)) return "an inbox source it describes is no object";
  const { kind, label, schema, credentials, destination, messengerBot, identity } = given;
  if (typeof kind !== "string" || !INBOX_KIND.test(kind)) return "an inbox source's kind is 3 to 32 lower-case letters, digits and dashes, starting with a letter";
  const field = (value: unknown) => typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(value);
  const at = `its inbox source ${kind}`;
  if (typeof label !== "string" || label.trim().length === 0 || label.length > 60 || /[\p{Cc}\p{Cf}]/u.test(label)) return `${at}: its label is one line of at most 60 characters`;
  if (!schema || typeof (schema as { safeParse?: unknown }).safeParse !== "function") return `${at}: its schema is not one made with lib.z`;
  if (!Array.isArray(credentials) || credentials.length > 10 || !credentials.every((path) => typeof path === "string" && (field(path) || (path.endsWith(".*") && field(path.slice(0, -2)))))) return `${at}: its credentials are up to 10 field names (a map's values as <field>.*)`;
  if (destination !== undefined) {
    if (!record(destination)) return `${at}: its destination names its URL field ({url}) or its host and port fields ({host, port})`;
    const keys = Object.keys(destination).sort().join(",");
    const ok = (keys === "url" || keys === "base,url") ? field(destination.url) && (destination.base === undefined || typeof destination.base === "boolean") : keys === "host,port" && field(destination.host) && field(destination.port);
    if (!ok) return `${at}: its destination names its URL field ({url}) or its host and port fields ({host, port})`;
  }
  if (messengerBot !== undefined && !field(messengerBot)) return `${at}: its messenger bot is named by one field`;
  if (!record(identity)) return `${at}: its identity is {omit: [fields]} or {botOf: field}`;
  const keys = Object.keys(identity);
  const identityOk = keys.length === 1 && (("omit" in identity && Array.isArray(identity.omit) && identity.omit.length <= 20 && identity.omit.every(field)) || ("botOf" in identity && field(identity.botOf)));
  if (!identityOk) return `${at}: its identity is {omit: [fields]} or {botOf: field}`;
  // Its credentials never in what it is fingerprinted by: a rotated password must not reset an inbox's state, and a
  // fingerprint is no place for a secret.
  if ("omit" in identity) {
    const omitted = new Set(identity.omit as string[]);
    const leaked = (credentials as string[]).find((path) => !omitted.has(path.endsWith(".*") ? path.slice(0, -2) : path));
    if (leaked) return `${at}: its identity must omit its credential ${leaked}`;
  } else if (!(credentials as string[]).every((path) => path === identity.botOf)) return `${at}: a kind fingerprinted by its bot has no other credential`;
  return undefined;
}

/** A described kind's schema, as the seam parses a source's own fields with it (`kind` aside). */
export function parseKindFields(schema: ZodType, source: SourceFields): { ok: true; fields: Record<string, unknown> } | { ok: false } {
  const { kind: _kind, ...fields } = source;
  const parsed = schema.safeParse(fields);
  return parsed.success && record(parsed.data) ? { ok: true, fields: parsed.data } : { ok: false };
}
