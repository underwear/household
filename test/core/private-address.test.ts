import { describe, expect, test } from "bun:test";
import { canonicalAddress, inSubnet, isLanAddress, isLocalName, isPrivateNetworkAddress, isPublicAddress, parseIpv6, unwrapV4 } from "../../src/core/private-address";

describe("isPublicAddress", () => {
  test.each(["93.184.215.14", "1.1.1.1", "8.8.8.8", "100.63.255.255", "100.128.0.1", "172.32.0.1", "2606:4700::1111", "2a00:1450:4001::200e", "::ffff:93.184.215.14", "::ffff:5db8:d70e", "64:ff9b::808:808", "2002:808:808::1"])(
    "%p is public",
    (address) => expect(isPublicAddress(address)).toBe(true),
  );

  test.each([
    ["0.0.0.0", "unspecified"],
    ["0.250.250.254", "this network (OrbStack's host)"],
    ["10.1.2.3", "RFC 1918"],
    ["172.16.0.1", "RFC 1918"],
    ["172.31.255.255", "RFC 1918 (Docker)"],
    ["192.168.65.254", "RFC 1918 (Docker Desktop's host)"],
    ["127.0.0.1", "loopback"],
    ["127.8.9.10", "loopback"],
    ["169.254.169.254", "link-local: cloud metadata"],
    ["100.64.0.1", "CGNAT"],
    ["100.127.255.255", "CGNAT"],
    ["198.19.249.3", "benchmarking (OrbStack's machines)"],
    ["192.0.2.1", "documentation"],
    ["224.0.0.251", "multicast"],
    ["255.255.255.255", "broadcast"],
    ["::", "unspecified"],
    ["::1", "loopback"],
    ["[::1]", "loopback, bracketed"],
    ["fe80::1%eth0", "link-local with a zone"],
    ["fd00:ec2::254", "unique-local (AWS metadata)"],
    ["fc00::1", "unique-local"],
    ["ff02::1", "multicast"],
    ["::ffff:127.0.0.1", "IPv4-mapped loopback"],
    ["::FFFF:7f00:1", "IPv4-mapped loopback, hex"],
    ["::ffff:169.254.169.254", "IPv4-mapped metadata"],
    ["64:ff9b::a00:1", "NAT64 of 10.0.0.1"],
    ["2002:c0a8:101::1", "6to4 of 192.168.1.1"],
    ["2001:db8::1", "documentation"],
    ["2001::1", "Teredo"],
    ["::127.0.0.1", "IPv4-compatible"],
    ["localhost", "not an address"],
    ["1.2.3", "not an address"],
    ["1::2::3", "not an address"],
    ["012.0.0.1", "octal to C (10.0.0.1): no one meaning"],
    ["010.0.0.1", "octal to C"],
    ["0177.0.0.1", "octal to C (127.0.0.1)"],
  ])("%p is not public (%s)", (address) => expect(isPublicAddress(address)).toBe(false));
});

test("parseIpv6 reads every spelling into eight groups", () => {
  expect(parseIpv6("::")).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  expect(parseIpv6("1::")).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  expect(parseIpv6("::ffff:1.2.3.4")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x102, 0x304]);
  expect(parseIpv6("1:2:3:4:5:6:7:8")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  for (const bad of ["1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1::2::3", "::g", "12345::", "::a1.2.3.4", "1.2.3.4"]) expect(parseIpv6(bad)).toBeUndefined();
  expect(canonicalAddress("::FFFF:10.0.0.1")).toBe("10.0.0.1");
  expect(canonicalAddress("fe80:0::1")).toBe(canonicalAddress("FE80::1"));
});

describe("isLocalName", () => {
  test.each(["localhost", "app.localhost", "host.docker.internal", "metadata.google.internal", "printer.local", "nas.lan", "router.home.arpa", "household-gateway", "db", "nas.home", "git.corp", "wiki.intranet", "box.private", "app.test", "www.example", "x.invalid", "abc.onion", "1.0.0.10.in-addr.arpa", "b.a.ip6.arpa"])(
    "%p stays local",
    (host) => expect(isLocalName(host)).toBe(true),
  );
  test.each(["example.com", "internal.example.com", "local.example.com", "localhost.example.com"])("%p does not", (host) => expect(isLocalName(host)).toBe(false));
});

describe("isLanAddress", () => {
  test.each(["10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.2.120", "::ffff:192.168.1.1", "fd00::1", "fc00::1", "::ffff:c0a8:101", "::FFFF:C0A8:0101", "0:0:0:0:0:ffff:c0a8:101"])("%p is on a local network", (address) => expect(isLanAddress(address)).toBe(true));
  test.each(["127.0.0.1", "0.0.0.0", "169.254.169.254", "100.64.1.1", "172.32.0.1", "8.8.8.8", "::1", "fe80::1", "2606:4700::1111", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:a9fe:a9fe::", "printer.local", "::c0a8:101", "64:ff9b::a00:5", "64:ff9b::192.168.1.1", "2002:c0a8:101::1", "::ffff:0:c0a8:101"])("%p is not (NAT64, 6to4, compatible and translated forms of RFC 1918 reach no local network)", (address) => expect(isLanAddress(address)).toBe(false));
});

describe("unwrapV4: every IPv6 form that carries an IPv4 address gives it, dotted", () => {
  test.each([
    ["10.0.0.1", "10.0.0.1", "IPv4 itself"],
    ["::ffff:192.168.64.2", "192.168.64.2", "mapped"],
    ["::ffff:c0a8:4002", "192.168.64.2", "mapped, in hex"],
    ["::FFFF:C0A8:4002", "192.168.64.2", "mapped, in hex, uppercase"],
    ["0:0:0:0:0:ffff:c0a8:4002", "192.168.64.2", "mapped, written out"],
    ["0000:0000:0000:0000:0000:ffff:c0a8:4002", "192.168.64.2", "mapped, zero-padded"],
    ["[::ffff:c0a8:4002]", "192.168.64.2", "mapped, bracketed"],
    ["::ffff:c0a8:4002%en0", "192.168.64.2", "mapped, with a zone"],
    ["::ffff:0:c0a8:4002", "192.168.64.2", "translated (SIIT)"],
    ["::192.168.64.2", "192.168.64.2", "compatible"],
    ["::c0a8:4002", "192.168.64.2", "compatible, in hex"],
    ["::0.0.0.2", "0.0.0.2", "compatible, low"],
    ["64:ff9b::192.168.64.2", "192.168.64.2", "NAT64, well-known prefix, mixed notation"],
    ["64:ff9b::c0a8:4002", "192.168.64.2", "NAT64, in hex"],
    ["64:FF9B:0:0:0:0:C0A8:4002", "192.168.64.2", "NAT64, written out, uppercase"],
    ["2002:c0a8:4002::", "192.168.64.2", "6to4"],
    ["2002:c0a8:4002:1:2:3:4:5", "192.168.64.2", "6to4 with a subnet and host"],
    ["2002:a9fe:a9fe::1", "169.254.169.254", "6to4 of the metadata address"],
  ])("%p carries %p (%s)", (address, v4) => expect(unwrapV4(address)).toBe(v4));
  test.each([
    ["::", "unspecified: IPv6's own"],
    ["::1", "loopback: IPv6's own"],
    ["::0.0.0.1", "the same address as ::1"],
    ["fd00::1", "plain IPv6"],
    ["2606:4700::1111", "plain IPv6"],
    ["64:ff9b:1::c0a8:4002", "local-use NAT64: where it embeds IPv4 is the network's (refused by the screen)"],
    ["2001:0:4136:e378:8000:63bf:3fff:fdd2", "Teredo: not unwrapped (refused by the screen)"],
    ["::ffff:010.0.0.1", "an octal-looking tail: not an address"],
    ["127.1", "a short form: not an address"],
    ["0x7f.0.0.1", "hex: not an address"],
    ["2130706433", "a number: not an address"],
    ["localhost", "a name"],
  ])("%p carries none (%s)", (address) => expect(unwrapV4(address)).toBeUndefined());
});

describe("isPrivateNetworkAddress: RFC 1918, unique local and CGNAT, plain or mapped", () => {
  test.each(["10.0.0.5", "172.16.0.1", "192.168.1.5", "100.64.0.1", "100.101.102.103", "100.127.255.255", "fd12:3456::1", "fc00::1", "::ffff:6465:6667", "::ffff:192.168.1.5"])("%p is private", (address) => expect(isPrivateNetworkAddress(address)).toBe(true));
  test.each(["8.8.8.8", "100.63.255.255", "100.128.0.1", "127.0.0.1", "169.254.169.254", "192.0.2.1", "198.18.0.1", "::1", "fe80::1", "2606:4700::1111", "::ffff:7f00:1", "64:ff9b::6440:1", "2002:6465:6667::", "::6465:6667", "::ffff:0:a00:1"])("%p is not", (address) => expect(isPrivateNetworkAddress(address)).toBe(false));
});

test("inSubnet: by prefix, IPv4 and IPv6, never across families or on a malformed subnet", () => {
  expect(inSubnet("192.168.139.200", "192.168.139.3/23")).toBe(true);
  expect(inSubnet("192.168.140.1", "192.168.139.3/23")).toBe(false);
  expect(inSubnet("fd00:1::9", "fd00:1::1/64")).toBe(true);
  expect(inSubnet("fd00:1:0:1::9", "fd00:1::1/64")).toBe(false);
  expect(inSubnet("fd00:1::9", "fd00::/7")).toBe(true);
  for (const [address, subnet] of [["10.0.0.1", "::/0"], ["fd00::1", "10.0.0.0/8"], ["10.0.0.1", "10.0.0.0"], ["10.0.0.1", "10.0.0.0/x"], ["fd00::1", "fd00::/129"]]) expect(inSubnet(address!, subnet!)).toBe(false);
});
