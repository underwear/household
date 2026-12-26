import { cidrContains, parseCidr, parseIpv4, type Cidr } from "./cidr";

// What a host allowed only by a wildcard (`*`, `*.example.com`) or by a grant from chat may not be: anything but the
// public internet. An exact entry the owner wrote names its host on purpose (`db.internal:5432`), so none of this
// applies to it.

/** Not the public internet: this network, private, CGNAT, loopback, link-local (cloud metadata), reserved, multicast. */
const PRIVATE_V4: Cidr[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
].map((text) => parseCidr(text)!);

/** A home or office network: RFC 1918. What an owner may approve from chat for one bot, the address shown to them. */
const LAN_V4: Cidr[] = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"].map((text) => parseCidr(text)!);

/** Names that never leave the local network, whatever DNS says of them. */
const LOCAL_SUFFIXES = ["localhost", "local", "internal", "lan", "localdomain", "home.arpa", "home", "corp", "intranet", "private", "test", "example", "invalid", "onion", "in-addr.arpa", "ip6.arpa"];

/** The eight 16-bit groups of an IPv6 address (`::`, an IPv4 tail and a `%zone` allowed), or undefined. */
export function parseIpv6(text: string): number[] | undefined {
  let rest = text.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "");
  const dotted = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(rest);
  if (dotted) {
    const ip = parseIpv4(dotted[1]!);
    if (ip === undefined || !rest.includes(":")) return undefined;
    rest = `${rest.slice(0, -dotted[1]!.length)}${Math.floor(ip / 0x10000).toString(16)}:${(ip % 0x10000).toString(16)}`;
  }
  const halves = rest.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (part: string) => (part === "" ? [] : part.split(":"));
  const head = groupsOf(halves[0]!);
  const tail = halves.length === 2 ? groupsOf(halves[1]!) : [];
  if (![...head, ...tail].every((group) => /^[0-9a-f]{1,4}$/.test(group))) return undefined;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const hex = (group: string) => parseInt(group, 16);
  return [...head.map(hex), ...new Array<number>(halves.length === 2 ? missing : 0).fill(0), ...tail.map(hex)];
}

const publicV4 = (ip: number) => !PRIVATE_V4.some((cidr) => cidrContains(cidr, ip));

/**
 * Whether an address (IPv4 or IPv6, as DNS or a CONNECT gives it) is on the public internet. Anything that does
 * not parse is not. IPv6 forms that carry an IPv4 address (mapped, NAT64, 6to4) are judged by it.
 */
export function isPublicAddress(text: string): boolean {
  const v4 = parseIpv4(text);
  if (v4 !== undefined) return publicV4(v4);
  const groups = parseIpv6(text);
  if (!groups) return false;
  const [a, b, c, d, e, f, g, h] = groups as [number, number, number, number, number, number, number, number];
  const zeros = (...parts: number[]) => parts.every((part) => part === 0);
  if (zeros(a, b, c, d, e) && f === 0xffff) return publicV4(g * 0x10000 + h); // ::ffff:a.b.c.d
  if (a === 0x64 && b === 0xff9b && zeros(c, d, e, f)) return publicV4(g * 0x10000 + h); // NAT64
  if (a === 0x2002) return publicV4(b * 0x10000 + c); // 6to4
  // Only 2000::/3 is global unicast: ::1, ::, fc00::/7, fe80::/10, ff00::/8 and the rest are not.
  if ((a & 0xe000) !== 0x2000) return false;
  // 2001::/23 is special-purpose (Teredo, benchmarking, …); 2001:db8::/32 is for documentation.
  return !(a === 0x2001 && (b < 0x200 || b === 0xdb8));
}

/** CGNAT, `100.64.0.0/10`: Tailscale's and other overlay networks' addresses. */
const CGNAT_V4 = parseCidr("100.64.0.0/10")!;

/**
 * The IPv4 address an IPv6 one carries, dotted, judged as that IPv4 address before any check: mapped `::ffff:a.b.c.d`
 * (also written in hex, `::ffff:c0a8:4002`), translated `::ffff:0:a.b.c.d`, compatible `::a.b.c.d` (not `::` or
 * `::1`), NAT64's well-known prefix `64:ff9b::/96`, and 6to4 `2002::/16`. A plain IPv4 address is itself (in its one
 * spelling); a plain IPv6 address, or text that is not an address, is undefined.
 */
export function unwrapV4(text: string): string | undefined {
  const dotted = (ip: number) => [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join(".");
  if (!text.includes(":")) {
    const v4 = parseIpv4(text);
    return v4 === undefined ? undefined : dotted(v4);
  }
  const groups = parseIpv6(text);
  if (!groups) return undefined;
  const [a, b, c, d, e, f, g, h] = groups as [number, number, number, number, number, number, number, number];
  const zeros = (...parts: number[]) => parts.every((part) => part === 0);
  const low = g * 0x10000 + h;
  if (zeros(a, b, c, d, e) && f === 0xffff) return dotted(low); // mapped
  if (zeros(a, b, c, d) && e === 0xffff && f === 0) return dotted(low); // translated (SIIT)
  if (zeros(a, b, c, d, e, f) && !(g === 0 && h <= 1)) return dotted(low); // compatible; `::` and `::1` are IPv6's own
  if (a === 0x64 && b === 0xff9b && zeros(c, d, e, f)) return dotted(low); // NAT64, well-known prefix
  if (a === 0x2002) return dotted(b * 0x10000 + c); // 6to4
  return undefined;
}

/**
 * The IPv4 address itself, or the one a mapped IPv6 address (`::ffff:a.b.c.d`, also in hex) carries: what dual-stack
 * sockets connect to as that IPv4 address. Other forms that carry one (NAT64, 6to4, compatible, translated) reach it
 * through a gateway, if at all: never the local network.
 */
function plainOrMappedV4(text: string): number | undefined {
  if (!text.includes(":")) return parseIpv4(text);
  const groups = parseIpv6(text);
  if (!groups || !groups.slice(0, 5).every((group) => group === 0) || groups[5] !== 0xffff) return undefined;
  return groups[6]! * 0x10000 + groups[7]!;
}

/**
 * Whether an address is on a local network (RFC 1918, or an IPv6 unique local one, `fc00::/7`): another device
 * there, such as a printer or a NAS. Never loopback, link-local (cloud metadata) or a reserved range. A mapped address
 * is judged by its IPv4 one; NAT64, 6to4, compatible and translated forms of an RFC 1918 address are not on the local
 * network (refusals still judge them by it, `unwrapV4`). That it is not this machine's own address is the caller's to
 * check (`screenHost`).
 */
export function isLanAddress(text: string): boolean {
  const v4 = plainOrMappedV4(text);
  if (v4 !== undefined) return LAN_V4.some((cidr) => cidrContains(cidr, v4));
  const groups = parseIpv6(text);
  return !!groups && (groups[0]! & 0xfe00) === 0xfc00;
}

/**
 * Whether an address is "private" to an owner destination's `local` class: RFC 1918, IPv6 unique local `fc00::/7`, or
 * CGNAT `100.64.0.0/10` (Tailscale and other overlay networks); an IPv4 address only plain or mapped, as
 * `isLanAddress`. The always-refused addresses among them (`100.100.100.200`, `fd00:ec2::254`) are the destination
 * screen's to refuse, before this.
 */
export function isPrivateNetworkAddress(text: string): boolean {
  const v4 = plainOrMappedV4(text);
  return isLanAddress(text) || (v4 !== undefined && cidrContains(CGNAT_V4, v4));
}

/**
 * Cloud metadata services' IPv6 addresses: AWS's, Google Cloud's (IPv6-only instances), Oracle Cloud's (IPv6-only
 * VNICs), Scaleway's and Akamai Cloud's (Linode), each as its provider documents it. Unique local, so `isLanAddress`
 * takes them; never a device on the local network. (Their IPv4 addresses are link-local or CGNAT, never public or
 * local; Akamai's other IPv6 one, `fe80::a9fe:a9fe`, is link-local.)
 */
const CLOUD_METADATA_V6 = ["fd00:ec2::254", "fd20:ce::254", "fd00:c1::a9fe:a9fe", "fd00:42::42", "fd00:a9fe:a9fe::1"];

/** Whether an address is a cloud metadata service's IPv6 one, in any spelling. */
export function isCloudMetadataAddress(text: string): boolean {
  const address = canonicalAddress(text);
  return CLOUD_METADATA_V6.some((metadata) => canonicalAddress(metadata) === address);
}

/** Whether `address` lies in `subnet` (`192.168.64.0/24`, `fd00:1::/64`; the address part need not be the network's). */
export function inSubnet(address: string, subnet: string): boolean {
  const [base = "", bitsText = ""] = subnet.split("/");
  const bits = Number(bitsText);
  if (!/^\d{1,3}$/.test(bitsText)) return false;
  const v4 = parseIpv4(address);
  const cidr = parseCidr(`${base}/${bits}`);
  if (v4 !== undefined || cidr) return v4 !== undefined && !!cidr && cidrContains(cidr, v4);
  const groups = parseIpv6(address);
  const of = parseIpv6(base);
  if (!groups || !of || bits > 128) return false;
  return groups.every((group, index) => {
    const taken = Math.min(16, Math.max(0, bits - index * 16));
    const mask = taken === 0 ? 0 : (0xffff << (16 - taken)) & 0xffff;
    return (group & mask) === (of[index]! & mask);
  });
}

/** One spelling per address, to compare them (`::FFFF:10.0.0.1` is `10.0.0.1`, `fe80:0::1` is `fe80::1`). */
export function canonicalAddress(text: string): string {
  const v4 = parseIpv4(text);
  if (v4 !== undefined) return [v4 >>> 24, (v4 >>> 16) & 255, (v4 >>> 8) & 255, v4 & 255].join(".");
  return parseIpv6(text)?.map((group) => group.toString(16)).join(":") ?? text.toLowerCase();
}

/**
 * Whether a host name stays on the local network: one label (Docker's container names), `localhost`, `*.local`,
 * `*.internal` (`host.docker.internal`, cloud metadata), and the like.
 */
export function isLocalName(host: string): boolean {
  return !host.includes(".") || LOCAL_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}
