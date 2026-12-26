import { describe, expect, test } from "bun:test";
import {
  addressCategory,
  classifyAnswers,
  classifyLiteral,
  destinationRecordSchema,
  hostKey,
  MIXED,
  ownerHost,
  resourceLabel,
  screenClassified,
  THIS_COMPUTER,
  UNREACHABLE,
  urlDestination,
  type Classified,
} from "../../src/core/owner-destinations";

/** This machine: its LAN address and IPv6 one, loopback, a link-local, and a VM bridge with its subnet. */
const OWN = ["127.0.0.1", "0:0:0:0:0:0:0:1", "fe80::1", "192.168.1.5", "2a01:4f8::7", "192.168.64.1", "192.168.64.1/24", "fd07:b51a:cc66::1", "fd07:b51a:cc66::1/64"];

/** A literal as the owner typed it, classified. */
const literal = (typed: string) => {
  const host = ownerHost(typed);
  if (!("literal" in host)) return host;
  return classifyLiteral(host.literal, host.wrapped, OWN);
};

/** The forms an IPv6 address may carry an IPv4 one in. */
function carried(v4: string): string[] {
  const [a, b, c, d] = v4.split(".").map(Number) as [number, number, number, number];
  const hi = ((a << 8) | b).toString(16);
  const lo = ((c << 8) | d).toString(16);
  return [`::ffff:${v4}`, `::ffff:${hi}:${lo}`, `::FFFF:${hi.toUpperCase()}:${lo.toUpperCase()}`, `0:0:0:0:0:ffff:${hi}:${lo}`, `::ffff:0:${hi}:${lo}`, `::${v4}`, `::${hi}:${lo}`, `64:ff9b::${v4}`, `64:ff9b::${hi}:${lo}`, `2002:${hi}:${lo}::`, `2002:${hi}:${lo}:1::2`];
}

describe("the class table: what the owner typed fixes how far it may be reached", () => {
  test.each([
    ["8.8.8.8", "a public address of another machine"],
    ["192.168.1.20", "a LAN address of another machine"],
    ["100.101.102.103", "a Tailscale address of another machine"],
    ["fd12:3456::5", "a unique-local address of another machine"],
    ["2606:4700::1111", "a public IPv6 address"],
    ["[2606:4700::1111]", "bracketed, as a URL has it"],
    ["192.0.2.1", "a documentation address: exact, whatever it is"],
    ["::ffff:8.8.8.8", "a public address carried in IPv6"],
    ["64:ff9b::808:808", "NAT64 of a public address: connected to as written"],
  ])("%p is exact (%s)", (typed) => expect(literal(typed)).toMatchObject({ class: "exact" }));

  test.each([
    ["127.0.0.1", "127.0.0.1"],
    ["127.0.0.2", "127.0.0.2"],
    ["127.0.0.1.", "127.0.0.1"],
    ["::1", "0:0:0:0:0:0:0:1"],
    ["[::1]", "0:0:0:0:0:0:0:1"],
    ["0:0:0:0:0:0:0:1", "0:0:0:0:0:0:0:1"],
    ["192.168.1.5", "192.168.1.5"],
    ["2A01:4F8::7", "2a01:4f8:0:0:0:0:0:7"],
  ])("%p is loopback: this computer, as a plain literal", (typed, address) => expect(literal(typed)).toEqual({ class: "loopback", addresses: [address] }));

  test("`localhost` in any case, with a trailing dot, is never resolved: it is this computer", () => {
    for (const typed of ["localhost", "LOCALHOST", "LocalHost.", "localhost."]) expect(ownerHost(typed)).toEqual({ localhost: true });
    expect(ownerHost("app.localhost")).toEqual({ name: "app.localhost" }); // a name like another: what it resolves to is judged
  });

  test.each([
    [["93.184.215.14"], { class: "public", addresses: ["93.184.215.14"] }],
    [["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"], { class: "public", addresses: ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"] }],
    [["::ffff:5db8:d70e"], { class: "public", addresses: ["0:0:0:0:0:ffff:5db8:d70e"] }],
    [["192.168.1.20"], { class: "local", addresses: ["192.168.1.20"] }],
    [["100.101.102.103"], { class: "local", addresses: ["100.101.102.103"] }],
    [["10.0.0.7", "FD12:3456::7"], { class: "local", addresses: ["10.0.0.7", "fd12:3456:0:0:0:0:0:7"] }],
    [["192.168.1.20", "192.168.1.20"], { class: "local", addresses: ["192.168.1.20"] }],
  ] as const)("a name answering %p is %p", (answers, classified) => expect(classifyAnswers(answers, OWN)).toEqual(classified as unknown as Classified));

  test.each([
    [["93.184.215.14", "192.168.1.20"], MIXED],
    [["100.101.102.103", "8.8.8.8"], MIXED],
    [["127.0.0.1"], THIS_COMPUTER],
    [["93.184.215.14", "127.0.0.1"], THIS_COMPUTER],
    [["::1"], THIS_COMPUTER],
    [["192.168.1.5"], THIS_COMPUTER],
    [["2a01:4f8::7"], THIS_COMPUTER],
    [["192.168.64.9"], UNREACHABLE],
    [["fd07:b51a:cc66::9"], UNREACHABLE],
    [["169.254.169.254"], UNREACHABLE],
    [["100.100.100.200"], UNREACHABLE],
    [["fd00:ec2::254"], UNREACHABLE],
    [["192.0.2.1"], UNREACHABLE],
    [["198.18.0.1"], UNREACHABLE],
    [["240.0.0.1"], UNREACHABLE],
    [["2001:db8::1"], UNREACHABLE],
    [["not an address"], UNREACHABLE],
    [[], UNREACHABLE],
  ] as const)("a name answering %p is refused: %p", (answers, refused) => expect(classifyAnswers(answers, OWN)).toEqual({ refused }));
});

describe("always refused, whatever the class, in every form an IPv6 address carries it in", () => {
  const refused = ["0.0.0.0", "0.1.2.3", "169.254.169.254", "169.254.0.1", "100.100.100.200", "224.0.0.251", "239.255.255.250", "255.255.255.255", "192.168.64.1", "192.168.64.2"];
  test.each(refused)("%p: as a literal and as a DNS answer", (v4) => {
    expect(literal(v4)).toEqual({ refused: UNREACHABLE });
    expect(classifyAnswers([v4], OWN)).toEqual({ refused: UNREACHABLE });
    for (const form of carried(v4)) {
      expect([form, literal(form)]).toEqual([form, { refused: UNREACHABLE }]);
      expect([form, classifyAnswers([form], OWN)]).toEqual([form, { refused: UNREACHABLE }]);
      expect([form, classifyAnswers(["93.184.215.14", form], OWN)]).toEqual([form, { refused: UNREACHABLE }]);
    }
  });

  test("this computer is never reached through a form that carries it: 127.0.0.1 and its own LAN address", () => {
    for (const v4 of ["127.0.0.1", "127.8.9.10", "192.168.1.5"]) {
      for (const form of carried(v4)) {
        expect([form, literal(form)]).toEqual([form, { refused: THIS_COMPUTER }]);
        expect([form, classifyAnswers([form], OWN)]).toEqual([form, { refused: THIS_COMPUTER }]);
      }
    }
  });

  test.each([
    ["::", "unspecified"],
    ["0:0:0:0:0:0:0:0", "unspecified, written out"],
    ["ff02::1", "multicast"],
    ["FF05::FB", "multicast, uppercase"],
    ["fe80::1", "link-local"],
    ["fe80::a:b:c:d", "link-local"],
    ["febf::1", "link-local, the end of fe80::/10"],
    ["fd00:ec2::254", "AWS's metadata"],
    ["fd00:ec2:0:0:0:0:0:254", "AWS's metadata, written out"],
    ["64:ff9b:1::c0a8:4002", "local-use NAT64: the IPv4 address it reaches cannot be checked"],
    ["64:ff9b:1:c0a8:4000:200::", "local-use NAT64 at /48"],
    ["2001:0:4136:e378:8000:63bf:3fff:fdd2", "Teredo: the IPv4 address obfuscated"],
    ["2001::1", "Teredo"],
    ["fd07:b51a:cc66::9", "this machine's VM subnet"],
  ])("%p (%s)", (address) => {
    expect(literal(address)).toEqual({ refused: UNREACHABLE });
    expect(classifyAnswers([address], OWN)).toEqual({ refused: UNREACHABLE });
  });

  test("the categories, one by one", () => {
    expect(addressCategory("127.0.0.1", OWN)).toBe("loopback");
    expect(addressCategory("192.168.1.5", OWN)).toBe("own");
    expect(addressCategory("::ffff:c0a8:105", OWN)).toBe("own");
    expect(addressCategory("192.168.64.1", OWN)).toBe("refused"); // the bridge's own address: in its VM subnet first
    expect(addressCategory("192.168.1.20", OWN)).toBe("private");
    expect(addressCategory("8.8.8.8", OWN)).toBe("public");
    expect(addressCategory("192.0.2.1", OWN)).toBe("reserved");
    expect(addressCategory("2001:db8::1", OWN)).toBe("reserved");
    expect(addressCategory("garbage", OWN)).toBe("refused");
    expect(addressCategory("2130706433", OWN)).toBe("refused");
  });
});

describe("hosts as typed: one meaning each", () => {
  test.each([
    ["2130706433", "a number (127.0.0.1 to C's resolver)"],
    ["0x7f000001", "a hex number"],
    ["0x7f.1", "hex and short"],
    ["0x7F.0.0.1", "hex part, uppercase"],
    ["127.1", "short"],
    ["10.1", "short, private"],
    ["127.0.1", "three parts"],
    ["0177.0.0.1", "octal"],
    ["010.0.0.1", "a leading zero (octal to C: 8.0.0.1)"],
    ["012.0.0.1", "a leading zero (10.0.0.1)"],
    ["1.2.3.4.5", "five parts"],
    ["256.0.0.1", "a part over 255"],
    ["example.123", "a name that ends in a number"],
    ["example.0x1", "a name that ends in a hex number"],
    ["127.0.0.1..", "two trailing dots"],
  ])("%p is refused (%s)", (typed) => expect(ownerHost(typed)).toEqual({ refused: expect.stringContaining("not a") }));

  test.each([
    ["fe80::1%en0", "a zone"],
    ["[fe80::1%25en0]", "a zone, URL-encoded"],
    ["fd00::1%eth0", "a zone on another address"],
  ])("%p is refused (%s)", (typed) => expect(ownerHost(typed)).toEqual({ refused: expect.stringContaining("zone") }));

  test.each([
    ["[127.0.0.1]", "IPv4 in brackets"],
    ["::ffff:010.0.0.1", "an octal-looking IPv4 tail"],
    ["1::2::3", "two ::"],
    ["::g", "not hex"],
    ["12345::", "a group too long"],
    ["a..b", "an empty label"],
    ["exa mple.com", "a space"],
    ["exämple.com", "not ASCII (a URL gives punycode)"],
    ["-bad.example", "a label starting with -"],
    [".", "a dot"],
    ["", "nothing"],
    ["x".repeat(64) + ".example", "a label too long"],
  ])("%p is refused (%s)", (typed) => expect(ownerHost(typed)).toEqual({ refused: "not a host name or an address" }));

  test.each([
    ["Grafana.LAN", "grafana.lan"],
    ["grafana.lan.", "grafana.lan"],
    ["mail.example.com", "mail.example.com"],
    ["_imap._tcp.example.com", "_imap._tcp.example.com"],
    ["xn--exmple-cua.com", "xn--exmple-cua.com"],
    ["host-1", "host-1"],
    ["1password.com", "1password.com"],
    ["123.example.com", "123.example.com"],
  ])("%p is the name %p", (typed, name) => expect(ownerHost(typed)).toEqual({ name }));

  test.each([
    ["::ffff:192.168.1.20", "192.168.1.20", true],
    ["::ffff:c0a8:114", "0:0:0:0:0:ffff:c0a8:114", true],
    ["64:ff9b::192.168.1.20", "64:ff9b:0:0:0:0:c0a8:114", true],
    ["2002:c0a8:114::", "2002:c0a8:114:0:0:0:0:0", true],
    ["::c0a8:114", "0:0:0:0:0:0:c0a8:114", true],
    ["2606:4700::1111", "2606:4700:0:0:0:0:0:1111", false],
    ["192.168.1.20.", "192.168.1.20", false],
  ])("%p is the literal %p (carrying IPv4: %p)", (typed, address, wrapped) => expect(ownerHost(typed)).toEqual({ literal: address, wrapped }));

  test("a record stands for the config by the host's one spelling", () => {
    expect(hostKey("Grafana.LAN.")).toBe(hostKey("grafana.lan"));
    expect(hostKey("[::1]")).toBe(hostKey("0:0:0:0:0:0:0:1"));
    expect(hostKey("LOCALHOST.")).toBe("localhost");
    expect(hostKey("grafana.lan")).not.toBe(hostKey("grafana2.lan"));
  });

  test("a URL's destination: its host (WHATWG's reading of numbers) and port", () => {
    expect(urlDestination("https://Feeds.Example.com/rss")).toEqual({ host: "feeds.example.com", port: 443 });
    expect(urlDestination("http://grafana.lan:3000/api")).toEqual({ host: "grafana.lan", port: 3000 });
    expect(urlDestination("http://[::FFFF:127.0.0.1]:8080/")).toEqual({ host: "[::ffff:7f00:1]", port: 8080 });
    // A URL parser reads these as 127.0.0.1 itself: the screen sees what will be connected to.
    for (const url of ["http://0x7f.1/", "http://2130706433/", "http://0177.0.0.1/", "http://127.1/"]) expect(urlDestination(url)).toEqual({ host: "127.0.0.1", port: 80 });
    expect(urlDestination("ftp://example.com/")).toBeUndefined();
    expect(urlDestination("not a url")).toBeUndefined();
    expect(literal(urlDestination("http://[::FFFF:127.0.0.1]:8080/")!.host)).toEqual({ refused: THIS_COMPUTER });
  });
});

describe("screening a classified destination at a request", () => {
  const ports = new Set([8080, 7777, 20_001]);
  const record = (fields: Partial<{ class: Classified["class"]; addresses: string[]; host: string; port: number; resource: string }>) => ({ resource: "inbox:home/feed", host: "h.example", port: 443, class: "public" as const, addresses: ["93.184.215.14"], ...fields });

  test("loopback: never Household's or plugins' ports; another port is reached on loopback", () => {
    const loop = record({ class: "loopback", host: "localhost", addresses: ["127.0.0.1", "0:0:0:0:0:0:0:1"] });
    for (const port of ports) expect(screenClassified({ ...loop, port }, undefined, OWN, ports)).toEqual({ refused: `port ${port} on this computer is Household's own: choose another` });
    expect(screenClassified({ ...loop, port: 1143 }, undefined, OWN, ports)).toEqual({ address: "127.0.0.1", addresses: ["127.0.0.1", "0:0:0:0:0:0:0:1"] });
    const lanIp = record({ class: "loopback", host: "192.168.1.5", addresses: ["192.168.1.5"], port: 8080 });
    expect(screenClassified(lanIp, undefined, OWN, ports)).toMatchObject({ refused: expect.stringContaining("port 8080") });
  });

  test("loopback: an address that is no longer this computer's is refused", () => {
    const lanIp = record({ class: "loopback", host: "192.168.1.5", addresses: ["192.168.1.5"], port: 9000 });
    expect(screenClassified(lanIp, undefined, OWN, ports)).toEqual({ address: "192.168.1.5", addresses: ["192.168.1.5"] });
    expect(screenClassified(lanIp, undefined, ["127.0.0.1", "192.168.1.6"], ports)).toEqual({ refused: "192.168.1.5 is no longer this computer's address: save the inbox again" });
  });

  test("exact: the address only, screened again (this machine's addresses may have changed since)", () => {
    const exact = record({ class: "exact", host: "192.168.1.20", addresses: ["192.168.1.20"] });
    expect(screenClassified(exact, ["8.8.8.8"], OWN, ports)).toEqual({ address: "192.168.1.20", addresses: ["192.168.1.20"] });
    expect(screenClassified(exact, undefined, [...OWN, "192.168.1.20"], ports)).toEqual({ refused: UNREACHABLE });
    expect(screenClassified(exact, undefined, [...OWN, "192.168.1.0/24"], ports)).toEqual({ refused: UNREACHABLE });
  });

  test("public: public addresses only; a rebinding onto this computer, the LAN or metadata is refused", () => {
    const pub = record({});
    expect(screenClassified(pub, ["2606:4700::1111", "93.184.215.14"], OWN, ports)).toEqual({ address: "93.184.215.14", addresses: ["2606:4700:0:0:0:0:0:1111", "93.184.215.14"] });
    for (const answer of ["127.0.0.1", "192.168.1.20", "192.168.1.5", "169.254.169.254", "::ffff:7f00:1", "64:ff9b::a9fe:a9fe", "100.100.100.200"]) {
      expect([answer, screenClassified(pub, ["93.184.215.14", answer], OWN, ports)]).toEqual([answer, { refused: "h.example now resolves to an address outside the internet: save the inbox again to check it" }]);
    }
    expect(screenClassified(pub, [], OWN, ports)).toEqual({ refused: "cannot resolve h.example" });
  });

  test("local: pinned to the addresses shown; another address, even on the LAN, is refused with the words", () => {
    const local = record({ class: "local", host: "grafana.lan", addresses: ["192.168.1.20"], resource: "connector:mail/home/work" });
    expect(screenClassified(local, ["192.168.1.20"], OWN, ports)).toEqual({ address: "192.168.1.20", addresses: ["192.168.1.20"] });
    expect(screenClassified(local, ["::ffff:192.168.1.20"], OWN, ports)).toEqual({ address: "192.168.1.20", addresses: ["192.168.1.20"] });
    for (const answers of [["192.168.1.21"], ["192.168.1.20", "192.168.1.21"], ["8.8.8.8"], ["127.0.0.1"]]) {
      expect(screenClassified(local, answers, OWN, ports)).toEqual({ refused: "grafana.lan now resolves elsewhere; save the connection again to accept the new address" });
    }
    // The pinned address became this machine's own, or a VM subnet's: refused though it is the one shown.
    expect(screenClassified(local, ["192.168.1.20"], [...OWN, "192.168.1.20"], ports)).toMatchObject({ refused: expect.any(String) });
  });
});

test("records are read through their schema: a class from outside the list, a non-canonical address, an extra field, refused", () => {
  const good = { resource: "inbox:home/feed", host: "grafana.lan", port: 443, class: "local", addresses: ["192.168.1.20"], savedAt: "2026-12-26T10:00:00.000Z" };
  expect(destinationRecordSchema.safeParse(good).success).toBe(true);
  expect(destinationRecordSchema.safeParse({ ...good, adopted: true }).success).toBe(true);
  expect(destinationRecordSchema.safeParse({ resource: "inbox:home/feed", host: "h", port: 1, class: "unavailable", reason: UNREACHABLE, savedAt: good.savedAt, adopted: true }).success).toBe(true);
  for (const bad of [{ class: "any" }, { addresses: ["::ffff:c0a8:114"] }, { addresses: ["192.168.001.020"] }, { addresses: [] }, { port: 0 }, { port: 70000 }, { savedAt: "yesterday" }, { extra: 1 }, { adopted: false }]) {
    expect([bad, destinationRecordSchema.safeParse({ ...good, ...bad }).success]).toEqual([bad, false]);
  }
});

test("what the owner reads a destination as", () => {
  expect(resourceLabel("inbox:home/grafana")).toBe("inbox home/grafana");
  expect(resourceLabel("connector:mail/home/work")).toBe("Mail connection home/work");
});
