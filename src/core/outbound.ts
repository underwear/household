import { domainToASCII } from "node:url";
import { getPublicSuffix } from "tldts";
import { parseIpv4 } from "./cidr";
import { isLocalName, parseIpv6 } from "./private-address";

/*
 * Where a plugin's own traffic may go (`ctx.net`, grant `outbound`, p4-design.md §2.2): the hosts its manifest declares,
 * each canonical, and the rules every request and every redirect hop is checked by before anything is dialed. Pure:
 * resolving, screening the addresses and the connection itself are app/plugin-net.ts's and infra/outbound.ts's.
 */

/** The most hosts a manifest may declare. */
export const OUTBOUND_MAX_HOSTS = 32;
/** The port an entry or a URL without one means. */
export const OUTBOUND_PORT = 443;

/**
 * A declared host: an exact name, or a wildcard (`*.<suffix>`, `host` is the suffix) matching one or more labels in
 * front of its suffix and never the suffix itself. One port per entry, 443 when it says none.
 */
export interface OutboundEntry {
  host: string;
  port: number;
  wildcard: boolean;
}

/**
 * A host name in its one spelling: lower case, its trailing dot gone, an IDN as punycode. Undefined for what is no
 * DNS name (an empty label, a character no name has).
 */
export function canonicalHostName(text: string): string | undefined {
  const plain = text.trim().replace(/\.$/, "");
  if (!plain || plain.length > 253) return undefined;
  const ascii = domainToASCII(plain).toLowerCase();
  if (!ascii || ascii.length > 253) return undefined;
  const labels = ascii.split(".");
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return undefined;
  return ascii;
}

/** Whether `host` (as a URL gives it, maybe bracketed) is an IP address in any spelling a URL parser keeps. */
export function isAddressLiteral(host: string): boolean {
  return parseIpv4(host) !== undefined || host.startsWith("[") || host.includes(":") || parseIpv6(host) !== undefined;
}

/** A port as written in an entry: digits, no leading zero, 1 to 65535. */
function portOf(text: string): number | undefined {
  if (!/^[1-9]\d{0,4}$/.test(text)) return undefined;
  const port = Number(text);
  return port <= 65535 ? port : undefined;
}

/** The public suffix of a name, ICANN's or a private registry's (`s3.amazonaws.com`, `ngrok.io`): anyone may own a name under it. */
const publicSuffixOf = (host: string): string | null => getPublicSuffix(host, { allowPrivateDomains: true });

/**
 * One entry of `household.outbound.hosts` as written, canonical; or why it is refused, in a sentence. An exact host
 * (`api.example.org`, `api.example.org:8443`), never an address, `localhost`, a one-label name or one that stays on
 * the local network. A wildcard (`*.example.org`) only for a local plugin, and only over a suffix that is no public
 * suffix (`*.co.uk`, `*.ngrok.io`, `*.blob.core.windows.net` are refused: anyone can own a name there and would get the
 * plugin's tokens) with at least two labels.
 */
export function parseOutboundEntry(text: string, options: { wildcards: boolean }): OutboundEntry | { refused: string } {
  const shown = JSON.stringify(text.slice(0, 80));
  const refused = (why: string) => ({ refused: `household.outbound.hosts: ${shown} ${why}` });
  if (typeof text !== "string" || !text.trim()) return refused("is no host");
  const trimmed = text.trim();
  if (trimmed.includes("://") || trimmed.includes("/") || trimmed.includes("@")) return refused("must be a host, with an optional :port (no scheme, path or user)");
  if (trimmed.startsWith("[") || (trimmed.match(/:/g) ?? []).length > 1) return refused("is an address: name the host instead");
  const colon = trimmed.lastIndexOf(":");
  const name = colon >= 0 ? trimmed.slice(0, colon) : trimmed;
  const port = colon >= 0 ? portOf(trimmed.slice(colon + 1)) : OUTBOUND_PORT;
  if (port === undefined) return refused("has a port that is not 1 to 65535");
  const wildcard = name.startsWith("*.");
  if (name.slice(wildcard ? 2 : 0).includes("*")) return refused("may have a wildcard only as its first label (*.example.org)");
  const host = canonicalHostName(wildcard ? name.slice(2) : name);
  if (!host) return refused("is not a host name");
  if (parseIpv4(host) !== undefined || /^\d+$/.test(host.split(".").at(-1)!)) return refused("is an address: name the host instead");
  if (wildcard) {
    if (!options.wildcards) return refused("is a wildcard: a plugin that ships with Household names each host exactly");
    if (host.split(".").length < 2) return refused("is a wildcard over a top-level domain, a public suffix");
    if (publicSuffixOf(host) === host) return refused(`is a wildcard over ${host}, a public suffix: anyone can own a name under it, and would receive the plugin's tokens`);
  }
  if (isLocalName(host)) return refused("stays on this computer or its local network (localhost, a one-label name, .local, .internal and the like)");
  return { host, port, wildcard };
}

/** An entry as written back and shown: `host`, `host:port` for a port other than 443, `*.` before a wildcard's suffix. */
export function formatOutboundEntry(entry: OutboundEntry): string {
  const host = entry.wildcard ? `*.${entry.host}` : entry.host;
  return entry.port === OUTBOUND_PORT ? host : `${host}:${entry.port}`;
}

/**
 * Whether `entries` let a connection to `host:port` (canonical) through. An exact entry matches exactly. A wildcard
 * matches one or more labels in front of its suffix, never the suffix itself, and never a name whose own public suffix
 * lies below the wildcard's (`*.amazonaws.com` never covers `x.s3.amazonaws.com`, where `s3.amazonaws.com` is a public
 * suffix): what anyone can register stays out, whatever the manifest says.
 */
export function outboundCovers(entries: readonly OutboundEntry[], host: string, port: number): boolean {
  if (isAddressLiteral(host)) return false;
  return entries.some((entry) => {
    if (entry.port !== port) return false;
    if (!entry.wildcard) return entry.host === host;
    if (!host.endsWith(`.${entry.host}`)) return false;
    return publicSuffixOf(host) === publicSuffixOf(entry.host);
  });
}

/** A URL a plugin asked for, canonical, as the rules see it; `host` alone is ever said in an error. */
export interface OutboundTarget {
  url: URL;
  /** Canonical: lower case, no trailing dot, punycode. */
  host: string;
  port: number;
  /** What the `host` header says: the host, and its port when not 443. */
  authority: string;
  /** The path and the query, as sent. */
  path: string;
  /** Scheme, host and port: what a redirect crosses when it changes. */
  origin: string;
}

/** Why a URL is refused, in words naming its host at most (a path may carry a token: `/bot<token>/…`). */
export type OutboundRefusal = { refused: string };

/**
 * `input` (a plugin's URL, or a redirect's `Location` against `base`) canonical, for `scheme` only; or why not. The
 * words name the host only, never the path or the query.
 */
export function outboundTarget(input: string, scheme: "https:" | "wss:", base?: URL): OutboundTarget | OutboundRefusal {
  let url: URL;
  try { url = base ? new URL(input, base) : new URL(input); } catch { return { refused: "it is not a URL" }; }
  const raw = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const host = isAddressLiteral(raw) ? raw.toLowerCase() : canonicalHostName(raw);
  if (!host) return { refused: "it names no host" };
  if (url.protocol !== scheme) return { refused: `${host} is reached over ${scheme.slice(0, -1)} only` };
  if (url.username || url.password) return { refused: `a URL of ${host} may not carry a user or a password` };
  const port = url.port ? Number(url.port) : OUTBOUND_PORT;
  url.hostname = isAddressLiteral(raw) ? url.hostname : host;
  url.hash = "";
  const authority = port === OUTBOUND_PORT ? host : `${host}:${port}`;
  return { url, host, port, authority, path: `${url.pathname}${url.search}`, origin: `${url.protocol}//${authority}` };
}

/** The headers that carry credentials: dropped on a hop to another origin, whatever the plugin asks to keep. */
export const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization"] as const;
/** The CORS-safelisted request headers: what a hop to another origin keeps unless the plugin names more. */
export const SAFELISTED_HEADERS = ["accept", "accept-language", "content-language", "content-type"] as const;
/** The headers about a request's body, dropped when a redirect turns it into a GET without one. */
const BODY_HEADERS = ["content-type", "content-length", "content-encoding", "content-language", "content-location"];

/** A redirect's status (with a `Location` to follow). */
export const isRedirectStatus = (status: number) => status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

/**
 * What the next hop of a redirect sends, by the Fetch standard: a 303 (but for HEAD), and a 301 or 302 of a POST, become
 * a GET without the body (`dropBodyHeaders` then); a 307 or 308, and the rest, send the same method and body again.
 */
export function redirectedMethod(status: number, method: string): { method: string; keepBody: boolean } {
  const toGet = (status === 303 && method !== "HEAD") || ((status === 301 || status === 302) && method === "POST");
  return toGet ? { method: "GET", keepBody: false } : { method, keepBody: true };
}

/** Drops the headers about a body that is no longer sent, from `headers` in place. */
export function dropBodyHeaders(headers: Headers): void {
  for (const name of BODY_HEADERS) headers.delete(name);
}

/**
 * What a hop to another origin sends of `headers`, in place: the CORS-safelisted ones, and those the plugin names in
 * `keepHeaders`; never a credential (`authorization`, `cookie`, `proxy-authorization`) or one it declares as such
 * (`credentialHeaders`), even if it names it to keep. A header the plugin forgot is dropped, not sent to another host.
 */
export function crossOriginHeaders(headers: Headers, options: { credentialHeaders: readonly string[]; keepHeaders: readonly string[] }): void {
  const never = new Set<string>([...CREDENTIAL_HEADERS, ...options.credentialHeaders.map((name) => name.toLowerCase())]);
  const kept = new Set<string>([...SAFELISTED_HEADERS, ...options.keepHeaders.map((name) => name.toLowerCase())]);
  for (const name of [...headers.keys()]) if (never.has(name) || !kept.has(name)) headers.delete(name);
}

/** Where a named host's requests go instead (`HOUSEHOLD_OUTBOUND_ORIGINS`): a local test server. */
export interface OutboundOrigin {
  scheme: "http" | "https";
  address: string;
  port: number;
}

/**
 * `HOUSEHOLD_OUTBOUND_ORIGINS` (`api.example.org=http://127.0.0.1:9911,…`): each named host (an exact entry, port 443
 * unless it says one) sent to a server on this computer, for development and QA. Each mapping that is not one is said,
 * and left out.
 */
export function parseOutboundOrigins(text: string | undefined): { origins: Map<string, OutboundOrigin>; problems: string[] } {
  const origins = new Map<string, OutboundOrigin>();
  const problems: string[] = [];
  for (const part of (text ?? "").split(",").map((each) => each.trim()).filter(Boolean)) {
    const at = part.indexOf("=");
    const entry = at > 0 ? parseOutboundEntry(part.slice(0, at), { wildcards: false }) : { refused: "" };
    let origin: URL | undefined;
    try { origin = new URL(part.slice(at + 1)); } catch { origin = undefined; }
    const loopback = origin && (origin.hostname === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(origin.hostname) || origin.hostname === "[::1]");
    // A local name (`api.test`, `x.local`, localhost) is a host no plugin is ever let reach: said plainly, never as a bad form.
    const named = at > 0 ? canonicalHostName(part.slice(0, at).trim().replace(/:\d+$/, "")) : undefined;
    if ("refused" in entry && named && isLocalName(named)) {
      problems.push(`HOUSEHOLD_OUTBOUND_ORIGINS: ${JSON.stringify(named.slice(0, 80))} is a local name (.test, .local, localhost, a one-label name and the like), and a local name can never be an outbound host: map a public name instead (api.example.org=http://127.0.0.1:port); left out`);
      continue;
    }
    if ("refused" in entry || !origin || !loopback || !["http:", "https:"].includes(origin.protocol) || origin.pathname !== "/" || origin.search || origin.username || origin.password) {
      problems.push(`HOUSEHOLD_OUTBOUND_ORIGINS: ${JSON.stringify(part.slice(0, 120))} is not host=http://127.0.0.1:port (a host, and a server on this computer): left out`);
      continue;
    }
    const scheme = origin.protocol === "https:" ? "https" : "http";
    const address = origin.hostname === "localhost" ? "127.0.0.1" : origin.hostname.replace(/^\[(.*)\]$/, "$1");
    origins.set(`${entry.host}:${entry.port}`, { scheme, address, port: origin.port ? Number(origin.port) : scheme === "https" ? 443 : 80 });
  }
  return { origins, problems };
}

/** What doctor and status say while the outbound overrides are on. */
export const outboundOverridesLine = (hosts: readonly string[]) => `outbound overrides are on: ${hosts.join(", ")} go to local test servers (HOUSEHOLD_OUTBOUND_ORIGINS)`;
