import { z } from "zod";
import { cidrContains, parseCidr, parseIpv4 } from "./cidr";
import { canonicalAddress, inSubnet, isCloudMetadataAddress, isPrivateNetworkAddress, isPublicAddress, parseIpv6, unwrapV4 } from "./private-address";

// Owner destinations (p5-design.md §3.6): an address the owner typed into a workspace's config (an inbox's URL, a mail
// server) that Household reaches from this computer. Its class is fixed when the owner saves or tests it, and every
// later request is screened by that class and by the always-refused list below. Pure: the resolving and the records
// are app/owner-destinations.ts's.

/** How far a destination may be reached, as fixed when the owner saved or tested it. */
export const DESTINATION_CLASSES = ["exact", "loopback", "public", "local"] as const;
export type DestinationClass = (typeof DESTINATION_CLASSES)[number];

/** A destination classified: its class and the addresses it may be reached at (canonical; for `public`, as shown). */
export interface Classified {
  class: DestinationClass;
  addresses: string[];
}

/** What classifying a destination gives: its class, refused (the words), or a name that does not resolve now. */
export type Classification = Classified | { refused: string } | { unresolved: string };

/** Where a request to a destination may connect now: the address checked (and all it resolved to), or why not. */
/**
 * Where a request to a destination may connect now: the address checked (and all it resolved to), or why not.
 * `transient`: its name did not resolve just now (a DNS outage), no rule refused it: a source's failure, not its class.
 */
export type Screen = { address: string; addresses: string[] } | { refused: string; transient?: true };

export const THIS_COMPUTER = "use 127.0.0.1 or localhost for this computer";
export const UNREACHABLE = "that address isn't reachable from Household";
export const MIXED = "that name points both to the internet and to your network: use one or the other";
/** The most addresses a destination is pinned to: a name answering more is refused. */
export const MAX_ADDRESSES = 64;
export const TOO_MANY = `that name answers with more than ${MAX_ADDRESSES} addresses: use one that answers with fewer`;
export const NOT_PLAIN = "not a plain address: write it as four numbers from 0 to 255 without leading zeros (a.b.c.d)";

/**
 * What an address is to an owner destination:
 * - `refused`: always refused, whatever the class (unspecified, multicast, broadcast, link-local, metadata, a VM or
 *   container subnet of this machine, NAT64 transition forms whose IPv4 address cannot be checked, or not an address);
 * - `loopback`, `own`: this computer (loopback, or another of its own addresses);
 * - `public`, `private` (`isPrivateNetworkAddress`), `reserved` (neither: documentation, benchmarking, …).
 *
 * An IPv6 address carrying an IPv4 one is judged by the IPv4 one (`unwrapV4`). `own` is `ownAddresses()`'s list:
 * this machine's addresses, and its virtual networks' subnets (`address/bits`).
 */
export type AddressCategory = "refused" | "loopback" | "own" | "public" | "private" | "reserved";

const ALWAYS_REFUSED_V4 = ["0.0.0.0/8", "169.254.0.0/16", "224.0.0.0/4", "255.255.255.255/32", "100.100.100.200/32"].map((text) => parseCidr(text)!);
const LOOPBACK_V4 = parseCidr("127.0.0.0/8")!;
/**
 * IPv6 ranges always refused: unspecified, multicast, link-local, local-use NAT64 (RFC 8215: where it embeds the IPv4
 * address depends on a prefix length only its network knows), Teredo (the IPv4 address obfuscated). And the cloud
 * metadata addresses, from the one list `screenHost` uses too (`isCloudMetadataAddress`).
 */
const ALWAYS_REFUSED_V6 = ["::/128", "ff00::/8", "fe80::/10", "64:ff9b:1::/48", "2001::/32"];

export function addressCategory(address: string, own: readonly string[]): AddressCategory {
  const v4 = unwrapV4(address);
  const groups = v4 === undefined ? parseIpv6(address) : undefined;
  if (v4 === undefined && !groups) return "refused";
  const ip = v4 === undefined ? undefined : parseIpv4(v4)!;
  const alwaysRefused = ip !== undefined ? ALWAYS_REFUSED_V4.some((cidr) => cidrContains(cidr, ip)) : ALWAYS_REFUSED_V6.some((subnet) => inSubnet(address, subnet)) || isCloudMetadataAddress(address);
  if (alwaysRefused) return "refused";
  const subnets = own.filter((entry) => entry.includes("/"));
  if (subnets.some((subnet) => inSubnet(address, subnet) || (v4 !== undefined && inSubnet(v4, subnet)))) return "refused";
  if (ip !== undefined ? cidrContains(LOOPBACK_V4, ip) : canonicalAddress(address) === "0:0:0:0:0:0:0:1") return "loopback";
  const mine = new Set(own.filter((entry) => !entry.includes("/")).map((entry) => unwrapV4(entry) ?? canonicalAddress(entry)));
  if (mine.has(v4 ?? canonicalAddress(address))) return "own";
  // Private or public as connected to: a mapped address as its IPv4 one, but NAT64, 6to4, compatible or translated forms
  // of a private address are no local network (`isLanAddress`).
  if (isPrivateNetworkAddress(address)) return "private";
  return isPublicAddress(address) ? "public" : "reserved";
}

/**
 * A host as the owner typed it, read once: `localhost`; an IP literal (bracketed or not; a trailing dot and case
 * ignored); a name; or refused. A host that ends in a number is an IPv4 address to every URL parser and to C's
 * resolver, which also read `127.1`, `0x7f.1`, `2130706433` and `0177.0.0.1` (octal) as addresses: only the plain
 * dotted form, four numbers without leading zeros, is accepted, so one host has one meaning. An IPv6 literal with a
 * zone (`fe80::1%en0`) is refused: a zone belongs to link-local addresses, which are refused anyway.
 */
export type OwnerHost = { localhost: true } | { literal: string; /** Typed as IPv6, carrying IPv4 (`unwrapV4`). */ wrapped: boolean } | { name: string } | { refused: string };

const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

export function ownerHost(typed: string): OwnerHost {
  const bad = { refused: "not a host name or an address" };
  if (typed.length === 0 || typed.length > 255) return bad;
  const lower = typed.toLowerCase();
  const bracketed = /^\[(.*)\]$/.exec(lower);
  if (bracketed || lower.includes(":")) {
    const inner = bracketed ? bracketed[1]! : lower;
    if (inner.includes("%")) return { refused: "an address with a zone (%…) is not accepted: use the address alone" };
    if (!inner.includes(":") || !parseIpv6(inner)) return bad;
    return { literal: canonicalAddress(inner), wrapped: unwrapV4(inner) !== undefined };
  }
  const host = lower.endsWith(".") && lower !== "." ? lower.slice(0, -1) : lower;
  const labels = host.split(".");
  if (host === "localhost") return { localhost: true };
  // WHATWG's "ends in a number": the last label is decimal digits or `0x` hex.
  if (/^(?:\d+|0x[0-9a-f]*)$/.test(labels.at(-1)!)) {
    const v4 = parseIpv4(host);
    return v4 !== undefined ? { literal: canonicalAddress(host), wrapped: false } : { refused: NOT_PLAIN };
  }
  if (host.length > 253 || !labels.every((label) => LABEL.test(label))) return bad;
  return { name: host };
}

/** How a host compares with another, for whether a record still stands for the config: its one spelling. */
export function hostKey(typed: string): string {
  const host = ownerHost(typed);
  if ("localhost" in host) return "localhost";
  if ("literal" in host) return host.literal;
  if ("name" in host) return host.name;
  return typed;
}

/** The loopback addresses `localhost` stands for: never resolved (a hosts file may say otherwise). */
export const LOCALHOST_ADDRESSES = ["127.0.0.1", "0:0:0:0:0:0:0:1"];

/** An IP literal's class, as typed: refused, `loopback` (this computer, in a plain spelling), or `exact`. */
export function classifyLiteral(literal: string, wrapped: boolean, own: readonly string[]): Classified | { refused: string } {
  const category = addressCategory(literal, own);
  if (category === "refused") return { refused: UNREACHABLE };
  // This computer only as a plain literal: never through a form an IPv6 address carries it in.
  if (category === "loopback" || category === "own") return wrapped ? { refused: THIS_COMPUTER } : { class: "loopback", addresses: [literal] };
  return { class: "exact", addresses: [literal] };
}

/**
 * A name's class from what it resolved to: `public` when every address is public, `local` (pinned to them) when every
 * one is private; refused for any address of this computer, any always-refused or reserved one, or a mix.
 */
export function classifyAnswers(answers: readonly string[], own: readonly string[]): Classified | { refused: string } {
  const addresses = [...new Set(answers.map(canonicalAddress))];
  if (addresses.length > MAX_ADDRESSES) return { refused: TOO_MANY };
  const categories = addresses.map((address) => addressCategory(address, own));
  for (const category of categories) {
    if (category === "loopback" || category === "own") return { refused: THIS_COMPUTER };
    if (category === "refused" || category === "reserved") return { refused: UNREACHABLE };
  }
  if (addresses.length === 0) return { refused: UNREACHABLE };
  if (categories.every((category) => category === "public")) return { class: "public", addresses };
  if (categories.every((category) => category === "private")) return { class: "local", addresses };
  return { refused: MIXED };
}

/** What an owner's destination is called where the owner reads of it (status, doctor). */
export function resourceLabel(resource: string): string {
  if (resource.startsWith("inbox:")) return `inbox ${resource.slice("inbox:".length)}`;
  if (resource.startsWith("connector:mail/")) return `Mail connection ${resource.slice("connector:mail/".length)}`;
  return resource;
}
/** What saving it again means to the owner: the inbox, or the connection. */
const saved = (resource: string) => (resource.startsWith("inbox:") ? "inbox" : "connection");

export const inboxResource = (house: string, name: string) => `inbox:${house}/${name}`;

/**
 * A destination's resource read back (`inbox:<workspace>/<name>`, `connector:<kind>/<workspace>/<connection>`): what a
 * plugin's run names, so core can tell whose it is (p5-design.md §3.8, n7). Undefined for anything else. A connection's
 * name is the rest of the resource after its workspace (it may hold `/`); no part is empty.
 */
// plugin-ids: a destination's resource kind (core's owner destinations), not the plugin `inbox`
export function parseResource(resource: string): { kind: "inbox"; house: string; name: string } | { kind: "connector"; connector: string; house: string; connection: string } | undefined {
  if (resource.length > 600 || /[\p{Cc}\p{Cf}]/u.test(resource)) return undefined;
  const inbox = /^inbox:([^/]+)\/(.+)$/.exec(resource);
  // plugin-ids: a destination's resource kind (core's owner destinations), not the plugin `inbox`
  if (inbox) return { kind: "inbox", house: inbox[1]!, name: inbox[2]! };
  const connector = /^connector:([^/]+)\/([^/]+)\/(.+)$/.exec(resource);
  if (connector) return { kind: "connector", connector: connector[1]!, house: connector[2]!, connection: connector[3]! };
  return undefined;
}
export const mailResource = (house: string, connection: string) => `connector:mail/${house}/${connection}`;

/** One address of a screened set to connect to: an IPv4 one when there is one. */
const pick = (addresses: string[]) => addresses.find((address) => !address.includes(":")) ?? addresses[0]!;

/**
 * Where a request to a classified destination may go now (`screenOwned`'s pure part): `answers` is what its name
 * resolves to now (for `public` and `local`; unused otherwise). Every address is screened again: this machine's
 * addresses may have changed since the save. `ports`: Household's reserved ports, plugins' held ports and the MITM and
 * preview ports in use, refused on this computer's addresses.
 */
export function screenClassified(record: { resource: string; host: string; port: number } & Classified, answers: readonly string[] | undefined, own: readonly string[], ports: ReadonlySet<number>): Screen {
  const { host, port } = record;
  if (record.class === "exact") {
    const category = addressCategory(record.addresses[0]!, own);
    return category === "refused" || category === "loopback" || category === "own" ? { refused: UNREACHABLE } : { address: record.addresses[0]!, addresses: [...record.addresses] };
  }
  if (record.class === "loopback") {
    if (!record.addresses.every((address) => ["loopback", "own"].includes(addressCategory(address, own)))) return { refused: `${host} is no longer this computer's address: save the ${saved(record.resource)} again` };
    if (ports.has(port)) return { refused: `port ${port} on this computer is Household's own: choose another` };
    return { address: pick(record.addresses), addresses: [...record.addresses] };
  }
  const addresses = [...new Set((answers ?? []).map(canonicalAddress))];
  if (addresses.length === 0) return { refused: `cannot resolve ${host}` };
  const categories = addresses.map((address) => addressCategory(address, own));
  if (record.class === "public") {
    if (categories.some((category) => category !== "public")) return { refused: `${host} now resolves to an address outside the internet: save the ${saved(record.resource)} again to check it` };
    return { address: pick(addresses), addresses };
  }
  const pinned = new Set(record.addresses);
  if (categories.some((category) => category !== "private") || addresses.some((address) => !pinned.has(address))) return { refused: `${host} now resolves elsewhere; save the ${saved(record.resource)} again to accept the new address` };
  return { address: pick(addresses), addresses };
}

/**
 * A destination from a URL the owner typed: its host (as a URL parser reads it) and port (as written, else its
 * scheme's); refused when the parser read an IPv4 address the owner did not spell plainly. WHATWG's parser reads
 * `0x7f.1`, `2130706433`, `0177.0.0.1`, `127.1`, a percent-encoded or full-width spelling as `127.0.0.1`: the host
 * as written must then be that address itself, as `ownerHost` requires of a host typed alone.
 */
export function urlDestination(url: string): { host: string; port: number } | { refused: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parseIpv4(parsed.hostname) !== undefined) {
    const written = rawHost(url);
    const plain = written?.toLowerCase().replace(/(?<=.)\.$/, "");
    if (plain !== parsed.hostname) return { refused: NOT_PLAIN };
  }
  return { host: parsed.hostname, port: parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80 };
}

/**
 * The host of an http(s) URL as written, up to the path, query or fragment (`\\` is a slash in these schemes), without
 * credentials or a port. Anything the parser would clean first (tabs, newlines, spaces around) stays: the host then
 * differs from the parser's reading and is refused, which is the safe side.
 */
function rawHost(url: string): string | undefined {
  const authority = /^https?:[/\\]*([^/\\?#]*)/i.exec(url)?.[1];
  if (authority === undefined) return undefined;
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  return host.startsWith("[") ? host.replace(/(?<=\]):\d*$/, "") : host.replace(/:\d*$/, "");
}

const canonical = z.string().max(64).refine((address) => (parseIpv4(address) !== undefined || parseIpv6(address) !== undefined) && canonicalAddress(address) === address);
const recordBase = {
  resource: z.string().min(1).max(600),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  savedAt: z.iso.datetime(),
  /** Classified without the owner seeing it: at the upgrade, or again after a hand edit of household.yaml. */
  adopted: z.literal(true).optional(),
};

/**
 * The record `destinations.v1.<resource>` holds, read back through this schema: a classified destination, or one the
 * upgrade (or a hand edit) found refused, `unavailable` with the save's words until the owner saves it again.
 */
export const destinationRecordSchema = z
  .discriminatedUnion("class", [
    z.strictObject({ ...recordBase, class: z.enum(DESTINATION_CLASSES), addresses: z.array(canonical).min(1).max(MAX_ADDRESSES) }),
    z.strictObject({ ...recordBase, class: z.literal("unavailable"), reason: z.string().min(1).max(500) }),
  ])
  .refine((record) => record.class === "unavailable" || fitsHost(record), "its class and addresses are not what its host can have");

/**
 * Whether a classified record's class and addresses are what its own host can have: an `exact` literal is its one
 * address; `loopback` is `localhost` with the loopback pair, or a literal that is its one address; `public` and `local`
 * are names. A record that does not fit is no record: never screened by.
 */
export function fitsHost(record: { host: string } & Classified): boolean {
  const host = ownerHost(record.host);
  const one = (address: string) => record.addresses.length === 1 && record.addresses[0] === address;
  switch (record.class) {
    case "exact":
      return "literal" in host && one(host.literal);
    case "loopback":
      return "localhost" in host ? record.addresses.length === LOCALHOST_ADDRESSES.length && LOCALHOST_ADDRESSES.every((address, index) => record.addresses[index] === address) : "literal" in host && one(host.literal);
    case "public":
    case "local":
      return "name" in host;
  }
}
export type DestinationRecord = z.infer<typeof destinationRecordSchema>;
export type ClassifiedRecord = Extract<DestinationRecord, { addresses: string[] }>;

export const DESTINATIONS_KEY_PREFIX = "destinations.v1.";
export const destinationKey = (resource: string) => `${DESTINATIONS_KEY_PREFIX}${resource}`;
