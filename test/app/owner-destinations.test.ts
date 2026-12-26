import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { destinationFindings } from "../../src/app/doctor";
import { KV_CATALOG } from "../../src/app/kv-catalog";
import { householdPorts, OwnerDestinations, type Destination } from "../../src/app/owner-destinations";
import { PortBook } from "../../src/app/plugin-host";
import { withHttpKinds } from "../plugins/http-channel-kit";
import { inboxResource, mailResource, MIXED, THIS_COMPUTER, TOO_MANY, UNREACHABLE } from "../../src/core/owner-destinations";
import { ConfigStore } from "../../src/infra/config-store";
import type { Resolve } from "../../src/infra/public-resolve";
import { fakeClock, tempDir } from "../helpers";

/** A key-value store in memory, as the records' is. */
function memoryKv() {
  const rows = new Map<string, string>();
  return { rows, get: (key: string) => rows.get(key), set: (key: string, value: string) => void rows.set(key, value), delete: (key: string) => void rows.delete(key), keysWithPrefix: (prefix: string) => [...rows.keys()].filter((key) => key.startsWith(prefix)).sort() };
}

/** A resolver spy: answers from `table` (changed as a test goes), counts what it was asked; never the network. */
function spy(table: Record<string, string[]>) {
  const asked: string[] = [];
  const resolve: Resolve = async (host) => {
    asked.push(host);
    const answer = table[host];
    if (!answer) throw new Error(`queryA ENOTFOUND ${host}`);
    return answer;
  };
  return { asked, table, resolve };
}

/** This machine: loopback, its LAN address, and a VM bridge with its subnet. */
const OWN = ["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.1.5", "192.168.64.1", "192.168.64.1/24"];

function setup(table: Record<string, string[]> = {}, options: { kv?: ReturnType<typeof memoryKv>; book?: PortBook; resolve?: Resolve; timeoutMs?: number } = {}) {
  const kv = options.kv ?? memoryKv();
  const dns = spy(table);
  const book = options.book ?? new PortBook(new Set([7080, 7081]));
  const destinations = new OwnerDestinations({ kv, resolve: options.resolve ?? dns.resolve, own: () => OWN, ports: householdPorts(book, () => []), clock: fakeClock(), ...(options.timeoutMs ? { resolveTimeoutMs: options.timeoutMs } : {}) });
  return { kv, dns, book, destinations };
}

const feed = (host: string, port = 443): Destination => ({ resource: inboxResource("home", "feed"), host, port });

test("a save classifies, keeps the record under destinations.v1.<resource>, and answers with the class and addresses", async () => {
  const { kv, dns, destinations } = setup({ "feeds.example.com": ["93.184.215.14"], "grafana.lan": ["192.168.1.20"] });
  expect(await destinations.save(feed("feeds.example.com"))).toEqual({ class: "public", addresses: ["93.184.215.14"] });
  expect(JSON.parse(kv.get("destinations.v1.inbox:home/feed")!)).toEqual({ resource: "inbox:home/feed", host: "feeds.example.com", port: 443, class: "public", addresses: ["93.184.215.14"], savedAt: "1970-01-01T00:00:00.000Z" });
  expect(await destinations.save(feed("grafana.lan", 3000))).toEqual({ class: "local", addresses: ["192.168.1.20"] });
  expect(destinations.state(feed("grafana.lan", 3000))).toMatchObject({ state: "classified", record: { class: "local", addresses: ["192.168.1.20"] } });
  expect(dns.asked).toEqual(["feeds.example.com", "grafana.lan"]);
  // `localhost` and literals are never resolved.
  expect(await destinations.save(feed("localhost", 1143))).toEqual({ class: "loopback", addresses: ["127.0.0.1", "0:0:0:0:0:0:0:1"] });
  expect(await destinations.save(feed("192.168.1.5", 8000))).toEqual({ class: "loopback", addresses: ["192.168.1.5"] });
  expect(await destinations.save(feed("192.168.1.30", 8000))).toEqual({ class: "exact", addresses: ["192.168.1.30"] });
  expect(dns.asked).toEqual(["feeds.example.com", "grafana.lan"]);
  expect(destinations.resources()).toEqual(["inbox:home/feed"]);
});

test("a refused or unresolvable save throws its words and keeps what was there; a test of a draft keeps nothing", async () => {
  const { kv, destinations } = setup({ "ok.example.com": ["93.184.215.14"], "both.example.com": ["93.184.215.14", "192.168.1.20"], "me.example.com": ["127.0.0.1"], "vm.example.com": ["::ffff:c0a8:4002"] });
  await destinations.save(feed("ok.example.com"));
  const before = kv.get("destinations.v1.inbox:home/feed");
  await expect(destinations.save(feed("both.example.com"))).rejects.toThrow(`both.example.com: ${MIXED}`);
  await expect(destinations.save(feed("me.example.com"))).rejects.toThrow(`me.example.com: ${THIS_COMPUTER}`);
  await expect(destinations.save(feed("vm.example.com"))).rejects.toThrow(`vm.example.com: ${UNREACHABLE}`);
  await expect(destinations.save(feed("169.254.169.254", 80))).rejects.toThrow(UNREACHABLE);
  await expect(destinations.save(feed("0x7f.1", 80))).rejects.toThrow("not a plain address");
  await expect(destinations.save(feed("nowhere.example.com"))).rejects.toThrow("cannot resolve nowhere.example.com: queryA ENOTFOUND nowhere.example.com");
  await expect(destinations.save(feed("ok.example.com", 0))).rejects.toThrow("port 0 is not a port");
  expect(kv.get("destinations.v1.inbox:home/feed")).toBe(before);
  // "Test connection" on an unsaved draft: classified for that call alone.
  expect(await destinations.classify("both.example.com", 443)).toEqual({ refused: MIXED });
  expect(await destinations.classify("nowhere.example.com", 443)).toEqual({ unresolved: "cannot resolve nowhere.example.com: queryA ENOTFOUND nowhere.example.com" });
  expect(await destinations.classify("ok.example.com", 8443)).toEqual({ class: "public", addresses: ["93.184.215.14"] });
  expect(kv.get("destinations.v1.inbox:home/feed")).toBe(before);
});

test("rebinding: a public name that now answers this computer, the LAN or metadata is refused; the resolver is asked once per request", async () => {
  const { dns, destinations } = setup({ "feeds.example.com": ["93.184.215.14"] });
  await destinations.save(feed("feeds.example.com"));
  dns.asked.length = 0;
  expect(await destinations.screen(feed("feeds.example.com"))).toEqual({ address: "93.184.215.14", addresses: ["93.184.215.14"] });
  for (const answer of [["127.0.0.1"], ["93.184.215.14", "127.0.0.1"], ["192.168.1.20"], ["192.168.1.5"], ["::ffff:c0a8:4002"], ["169.254.169.254"], ["64:ff9b::a9fe:a9fe"], ["fd00:ec2::254"], ["100.100.100.200"]]) {
    dns.table["feeds.example.com"] = answer;
    const screened = await destinations.screen(feed("feeds.example.com"));
    expect([answer, screened]).toEqual([answer, { refused: "feeds.example.com now resolves to an address outside the internet: save the inbox again to check it" }]);
  }
  expect(dns.asked).toEqual(new Array(10).fill("feeds.example.com"));
  dns.table["feeds.example.com"] = ["93.184.215.15"];
  expect(await destinations.screen(feed("feeds.example.com"))).toEqual({ address: "93.184.215.15", addresses: ["93.184.215.15"] });
});

test("rebinding: a local name is reached at its pinned address only; another address is refused with the words, and doctor says so", async () => {
  const { dns, destinations } = setup({ "grafana.lan": ["192.168.1.20"] });
  const grafana = { resource: inboxResource("home", "grafana"), host: "grafana.lan", port: 3000 };
  await destinations.save(grafana);
  expect(await destinations.screen(grafana)).toEqual({ address: "192.168.1.20", addresses: ["192.168.1.20"] });
  expect(destinations.notes([grafana])).toEqual([]);
  dns.table["grafana.lan"] = ["192.168.1.21"];
  const moved = "grafana.lan now resolves elsewhere; save the inbox again to accept the new address";
  expect(await destinations.screen(grafana)).toEqual({ refused: moved });
  expect(destinations.notes([grafana])).toEqual([`inbox home/grafana: ${moved}`]);
  dns.table["grafana.lan"] = ["127.0.0.1"];
  expect(await destinations.screen(grafana)).toEqual({ refused: moved });
  // Back on its address: reached, and the line goes. Saving again accepts a new one.
  dns.table["grafana.lan"] = ["192.168.1.20"];
  expect(await destinations.screen(grafana)).toMatchObject({ address: "192.168.1.20" });
  expect(destinations.notes([grafana])).toEqual([]);
  dns.table["grafana.lan"] = ["192.168.1.21"];
  await destinations.screen(grafana);
  expect(await destinations.save(grafana)).toEqual({ class: "local", addresses: ["192.168.1.21"] });
  expect(destinations.notes([grafana])).toEqual([]);
  expect(await destinations.screen(grafana)).toMatchObject({ address: "192.168.1.21" });
});

test("loopback: Household's reserved ports, a plugin's held port and the MITM's and previews' are refused; nothing is resolved", async () => {
  const book = new PortBook(new Set([7080]));
  book.reserve(7081, 20_001, 20_002);
  book.hold(9999, "some-plugin");
  let inUse = [31_000];
  const kv = memoryKv();
  const dns = spy({});
  const destinations = new OwnerDestinations({ kv, resolve: dns.resolve, own: () => OWN, ports: householdPorts(book, () => inUse), clock: fakeClock() });
  for (const port of [7080, 7081, 20_001, 20_002, 9999, 31_000]) {
    for (const host of ["localhost", "127.0.0.1", "[::1]", "192.168.1.5"]) {
      const at = { resource: mailResource("home", "bridge"), host, port };
      await destinations.save(at);
      expect([host, port, await destinations.screen(at)]).toEqual([host, port, { refused: `port ${port} on this computer is Household's own: choose another` }]);
    }
  }
  const bridge = { resource: mailResource("home", "bridge"), host: "localhost", port: 1143 };
  await destinations.save(bridge);
  expect(await destinations.screen(bridge)).toEqual({ address: "127.0.0.1", addresses: ["127.0.0.1", "0:0:0:0:0:0:0:1"] });
  // Held and in use as each request is screened, not as saved.
  book.hold(1143, "some-plugin");
  expect(await destinations.screen(bridge)).toMatchObject({ refused: expect.stringContaining("port 1143") });
  book.release(1143);
  inUse = [1143];
  expect(await destinations.screen(bridge)).toMatchObject({ refused: expect.stringContaining("port 1143") });
  inUse = [];
  expect(await destinations.screen(bridge)).toMatchObject({ address: "127.0.0.1" });
  expect(dns.asked).toEqual([]);
});

test("adoption: exact, loopback and public as saved, nothing shown; local pinned and listed by doctor", async () => {
  const { kv, destinations } = setup({ "feeds.example.com": ["93.184.215.14"], "grafana.lan": ["192.168.1.20"], "ts.example.com": ["100.101.102.103"] });
  const cases: [Destination, string, string[]][] = [
    [{ resource: inboxResource("home", "a"), host: "192.168.1.30", port: 80 }, "exact", ["192.168.1.30"]],
    [{ resource: inboxResource("home", "b"), host: "localhost", port: 8000 }, "loopback", ["127.0.0.1", "0:0:0:0:0:0:0:1"]],
    [{ resource: inboxResource("home", "c"), host: "192.168.1.5", port: 8000 }, "loopback", ["192.168.1.5"]],
    [{ resource: inboxResource("home", "d"), host: "feeds.example.com", port: 443 }, "public", ["93.184.215.14"]],
    [{ resource: inboxResource("home", "e"), host: "grafana.lan", port: 3000 }, "local", ["192.168.1.20"]],
    [{ resource: mailResource("home", "work"), host: "ts.example.com", port: 993 }, "local", ["100.101.102.103"]],
  ];
  for (const [destination, kind, addresses] of cases) {
    expect(await destinations.adopt(destination)).toMatchObject({ state: "classified", record: { class: kind, addresses, adopted: true } });
  }
  expect(destinations.notes(cases.map(([destination]) => destination))).toEqual([
    "inbox home/e: pinned to 192.168.1.20 at the upgrade: save it again if it moves",
    "Mail connection home/work: pinned to 100.101.102.103 at the upgrade: save it again if it moves",
  ]);
  // A record that stands is not classified again: the second start resolves nothing.
  const rows = new Map(kv.rows);
  const again = setup({ "grafana.lan": ["192.168.1.20"] }, { kv });
  for (const [destination] of cases) expect(await again.destinations.adopt(destination)).toMatchObject({ state: "classified" });
  expect(again.dns.asked).toEqual([]);
  expect(kv.rows).toEqual(rows);
  // Saving it again: the owner saw it, the line goes.
  await again.destinations.save(cases[4]![0]);
  expect(again.destinations.notes([cases[4]![0]])).toEqual([]);
});

test("adoption: refused by the new rule is unavailable with the save's words, never screened, until saved again", async () => {
  const { dns, destinations } = setup({ "me.example.com": ["127.0.0.1"], "both.example.com": ["93.184.215.14", "192.168.1.20"] });
  const cases: [Destination, string][] = [
    [{ resource: inboxResource("home", "bridge"), host: "192.168.64.7", port: 8080 }, UNREACHABLE], // a container on the VM bridge
    [{ resource: inboxResource("home", "hex"), host: "::ffff:c0a8:4007", port: 8080 }, UNREACHABLE],
    [{ resource: inboxResource("home", "me"), host: "me.example.com", port: 80 }, THIS_COMPUTER],
    [{ resource: inboxResource("home", "both"), host: "both.example.com", port: 443 }, MIXED],
    [{ resource: mailResource("home", "meta"), host: "169.254.169.254", port: 80 }, UNREACHABLE],
  ];
  for (const [destination, reason] of cases) {
    expect(await destinations.adopt(destination)).toEqual({ state: "unavailable", reason });
    expect(await destinations.screen(destination)).toEqual({ refused: `unavailable: ${reason}` });
  }
  expect(destinations.notes(cases.map(([destination]) => destination))).toEqual([
    `inbox home/bridge: unavailable: ${UNREACHABLE}`,
    `inbox home/hex: unavailable: ${UNREACHABLE}`,
    `inbox home/me: unavailable: ${THIS_COMPUTER}`,
    `inbox home/both: unavailable: ${MIXED}`,
    `Mail connection home/meta: unavailable: ${UNREACHABLE}`,
  ]);
  // It stays unavailable, though the name answers well now, until the owner saves it: never widened behind their back.
  dns.table["me.example.com"] = ["93.184.215.14"];
  dns.asked.length = 0;
  const me = cases[2]![0];
  expect(await destinations.adopt(me)).toEqual({ state: "unavailable", reason: THIS_COMPUTER });
  expect(await destinations.screen(me)).toEqual({ refused: `unavailable: ${THIS_COMPUTER}` });
  expect(dns.asked).toEqual([]);
  expect(await destinations.save(me)).toEqual({ class: "public", addresses: ["93.184.215.14"] });
  expect(await destinations.screen(me)).toEqual({ address: "93.184.215.14", addresses: ["93.184.215.14"] });
  expect(destinations.notes([me])).toEqual([]);
});

test("adoption: a name that does not resolve now stays unclassified, never reached, nothing kept; classified where it resolves", async () => {
  const { kv, dns, destinations } = setup({});
  const grafana = { resource: inboxResource("home", "grafana"), host: "grafana.lan", port: 3000 };
  expect(await destinations.adopt(grafana)).toEqual({ state: "unclassified" });
  expect(kv.rows.size).toBe(0);
  expect(await destinations.screen(grafana)).toEqual({ refused: "grafana.lan: waiting for its address" });
  expect(destinations.notes([grafana])).toEqual([]);
  expect(dns.asked).toEqual(["grafana.lan"]); // the screen of an unclassified one resolves nothing
  expect(await destinations.adopt(grafana)).toEqual({ state: "unclassified" });
  dns.table["grafana.lan"] = ["192.168.1.20"];
  expect(await destinations.adopt(grafana)).toMatchObject({ state: "classified", record: { class: "local", addresses: ["192.168.1.20"], adopted: true } });
  expect(destinations.notes([grafana])).toEqual(["inbox home/grafana: pinned to 192.168.1.20 at the upgrade: save it again if it moves"]);
  // A resolver that does not answer in time is a name that does not resolve.
  const slow = setup({}, { resolve: () => new Promise<string[]>(() => {}), timeoutMs: 20 });
  expect(await slow.destinations.adopt(grafana)).toEqual({ state: "unclassified" });
  expect(await slow.destinations.save(grafana).catch((error: Error) => error.message)).toBe("cannot resolve grafana.lan: timed out after 20 ms");
});

test("staleness: a record whose host or port no longer matches the config is void: never screened, classified again at adoption", async () => {
  const { dns, destinations } = setup({ "a.example.com": ["93.184.215.14"], "grafana.lan": ["192.168.1.20"] });
  await destinations.save(feed("a.example.com"));
  // The same host in another spelling still stands.
  for (const host of ["A.Example.COM", "a.example.com."]) expect(destinations.state(feed(host))).toMatchObject({ state: "classified" });
  // Another port: void.
  expect(destinations.state(feed("a.example.com", 8443))).toEqual({ state: "unclassified" });
  // Another host: void; never screened by the old record, the resolver not asked.
  dns.asked.length = 0;
  expect(await destinations.screen(feed("grafana.lan"))).toEqual({ refused: "grafana.lan: waiting for its address" });
  expect(dns.asked).toEqual([]);
  expect(await destinations.adopt(feed("grafana.lan"))).toMatchObject({ state: "classified", record: { host: "grafana.lan", class: "local", adopted: true } });
  expect(destinations.notes([feed("grafana.lan")])).toEqual(["inbox home/feed: pinned to 192.168.1.20 at the upgrade: save it again if it moves"]);
  // An unavailable record is void the same way: a new host is classified again.
  await destinations.adopt({ resource: inboxResource("home", "x"), host: "169.254.169.254", port: 80 });
  expect(await destinations.adopt({ resource: inboxResource("home", "x"), host: "a.example.com", port: 80 })).toMatchObject({ state: "classified", record: { class: "public" } });
});

test("a hand edit of household.yaml voids the record; applying the config classifies it again, with the doctor line", async () => {
  const dir = tempDir();
  const path = join(dir, "household.yaml");
  const yaml = (host: string) => `houses:\n  home:\n    network: {allow: []}\n    features: {inboxes: true}\n    pets:\n      sibling:\n    channels:\n      - {kind: telegram-private, token: "11:aa", chat: 1, pets: [sibling]}\n    inboxes:\n      - {name: mail, title: Mail, channel: "1", pets: [sibling], source: {kind: imap, host: ${host}, port: 993, username: me, password: pw}}\n`;
  writeFileSync(path, yaml("mail.lan"));
  const config = new ConfigStore(path, withHttpKinds, []);
  const fromConfig = async (): Promise<Destination> => {
    const house = (await config.load()).houses.find((each) => each.name === "home")!;
    const inbox = house.inboxes!.find((each) => each.name === "mail")!;
    if (inbox.source.kind !== "imap") throw new Error("an imap inbox");
    return { resource: inboxResource(house.name, inbox.name), host: inbox.source.host, port: inbox.source.port };
  };
  const { dns, destinations } = setup({ "mail.lan": ["192.168.1.40"], "mail2.lan": ["192.168.1.41"] });
  const first = await fromConfig();
  expect(await destinations.save(first)).toEqual({ class: "local", addresses: ["192.168.1.40"] });
  expect(await destinations.screen(first)).toMatchObject({ address: "192.168.1.40" });
  // The owner edits the file by hand: another server.
  writeFileSync(path, yaml("mail2.lan"));
  const edited = await fromConfig();
  expect(edited.host).toBe("mail2.lan");
  expect(destinations.state(edited)).toEqual({ state: "unclassified" });
  dns.asked.length = 0;
  expect(await destinations.screen(edited)).toEqual({ refused: "mail2.lan: waiting for its address" });
  expect(dns.asked).toEqual([]);
  expect(await destinations.adopt(edited)).toMatchObject({ state: "classified", record: { host: "mail2.lan", class: "local", addresses: ["192.168.1.41"], adopted: true } });
  expect(destinations.notes([edited])).toEqual(["inbox home/mail: pinned to 192.168.1.41 at the upgrade: save it again if it moves"]);
  expect(await destinations.screen(edited)).toMatchObject({ address: "192.168.1.41" });
  // Edited onto the VM bridge: unavailable, with the words.
  writeFileSync(path, yaml("192.168.64.9"));
  expect(await destinations.adopt(await fromConfig())).toEqual({ state: "unavailable", reason: UNREACHABLE });
});

test("an adoption never overwrites a save made while it resolved", async () => {
  let release: (answers: string[]) => void = () => {};
  const kv = memoryKv();
  let slow = true;
  const resolve: Resolve = (host) => (slow ? new Promise((resolve) => { release = resolve; }) : Promise.resolve(host === "grafana.lan" ? ["192.168.1.20"] : ["93.184.215.14"]));
  const { destinations } = setup({}, { kv, resolve });
  const adopting = destinations.adopt(feed("grafana.lan"));
  await Bun.sleep(0);
  slow = false;
  await destinations.save(feed("grafana.lan"));
  release(["192.168.1.99"]);
  expect(await adopting).toMatchObject({ state: "classified", record: { addresses: ["192.168.1.20"] } });
  expect(JSON.parse(kv.get("destinations.v1.inbox:home/feed")!)).not.toHaveProperty("adopted");
});

/** A resolver spy that holds each answer until the test lets it go, counting what it was asked. */
function heldResolver(answers: Record<string, string[]>) {
  const asked: string[] = [];
  const waiting: { host: string; go: () => void }[] = [];
  const resolve: Resolve = (host) => {
    asked.push(host);
    return new Promise((done) => waiting.push({ host, go: () => done(answers[host] ?? []) }));
  };
  /** Lets go of the answers held for `host` (every one held, without). */
  const release = (host?: string) => {
    for (const each of waiting.filter((one) => host === undefined || one.host === host)) {
      waiting.splice(waiting.indexOf(each), 1);
      each.go();
    }
  };
  return { asked, resolve, release };
}

test("compare and set: a save for another host made while an adoption resolved wins; the adoption writes nothing", async () => {
  const held = heldResolver({ "grafana.lan": ["192.168.1.20"], "feeds.example.com": ["93.184.215.14"] });
  const kv = memoryKv();
  const { destinations } = setup({}, { kv, resolve: held.resolve });
  const adopting = destinations.adopt(feed("grafana.lan"));
  await Bun.sleep(0);
  expect(held.asked).toEqual(["grafana.lan"]);
  // The owner saves another host meanwhile: its resolving is let go first, then the adoption's.
  const saving = destinations.save(feed("feeds.example.com"));
  await Bun.sleep(0);
  held.release("feeds.example.com");
  await saving;
  const saved = kv.get("destinations.v1.inbox:home/feed");
  expect(JSON.parse(saved!)).toMatchObject({ host: "feeds.example.com", class: "public" });
  // The adoption's answer is for grafana.lan, which the record no longer stands for: void, nothing written.
  held.release("grafana.lan");
  expect(await adopting).toEqual({ state: "unclassified" });
  expect(kv.get("destinations.v1.inbox:home/feed")).toBe(saved);
  expect(held.asked).toEqual(["grafana.lan", "feeds.example.com"]);
});

test("compare and set: a forget made while an adoption resolved wins; no record is left behind", async () => {
  const held = heldResolver({ "grafana.lan": ["192.168.1.20"] });
  const kv = memoryKv();
  const { destinations } = setup({}, { kv, resolve: held.resolve });
  // With a void record there (another host): the adoption starts from it, the forget removes it.
  kv.set("destinations.v1.inbox:home/feed", JSON.stringify({ resource: "inbox:home/feed", host: "old.lan", port: 443, class: "local", addresses: ["192.168.1.9"], savedAt: "2026-12-26T00:00:00.000Z" }));
  const adopting = destinations.adopt(feed("grafana.lan"));
  await Bun.sleep(0);
  destinations.forget(inboxResource("home", "feed"));
  held.release();
  expect(await adopting).toEqual({ state: "unclassified" });
  expect(kv.rows.size).toBe(0);
  // From nothing: a forget leaves it nothing, too (unchanged and absent: the adoption may write).
  const fresh = destinations.adopt(feed("grafana.lan"));
  await Bun.sleep(0);
  held.release();
  expect(await fresh).toMatchObject({ state: "classified", record: { class: "local" } });
  expect(held.asked).toEqual(["grafana.lan", "grafana.lan"]);
});

test("compare and set: a forget made while an adoption resolved wins when there was no record before, too", async () => {
  const held = heldResolver({ "grafana.lan": ["192.168.1.20"] });
  const kv = memoryKv();
  const { destinations } = setup({}, { kv, resolve: held.resolve });
  const adopting = destinations.adopt(feed("grafana.lan"));
  await Bun.sleep(0);
  expect(kv.rows.size).toBe(0);
  // The inbox is removed while its address resolves: nothing before, nothing after, and the adoption keeps nothing.
  destinations.forget(inboxResource("home", "feed"));
  held.release();
  expect(await adopting).toEqual({ state: "unclassified" });
  expect(kv.rows.size).toBe(0);
  expect(held.asked).toEqual(["grafana.lan"]);
});

test("what no record can hold becomes words, never a schema error: a port 0, a host over 255 characters, more than 64 answers", async () => {
  const many = Array.from({ length: 65 }, (_, index) => `93.184.215.${index + 1}`);
  const { kv, destinations } = setup({ "many.example.com": many });
  const long = `${"a".repeat(63)}.`.repeat(4) + "com";
  expect(long.length).toBeGreaterThan(255);
  for (const [destination, words] of [
    [feed("feeds.example.com", 0), "port 0 is not a port: use a number from 1 to 65535"],
    [feed("feeds.example.com", 70_000), "port 70000 is not a port: use a number from 1 to 65535"],
    [feed("feeds.example.com", 1.5), "port 1.5 is not a port: use a number from 1 to 65535"],
    [feed(long), "that host is not a host name or an address"],
    [feed(""), "that host is not a host name or an address"],
  ] as const) {
    expect(await destinations.adopt(destination)).toEqual({ state: "unavailable", reason: words });
    expect(await destinations.save(destination).catch((error: Error) => [error.constructor.name, error.message])).toEqual(["HouseholdError", words]);
  }
  expect(await destinations.adopt(feed("many.example.com"))).toEqual({ state: "unavailable", reason: TOO_MANY });
  expect(JSON.parse(kv.get("destinations.v1.inbox:home/feed")!)).toMatchObject({ class: "unavailable", reason: TOO_MANY });
  expect(await destinations.save(feed("many.example.com")).catch((error: Error) => [error.constructor.name, error.message])).toEqual(["HouseholdError", `many.example.com: ${TOO_MANY}`]);
});

test("a record that does not fit its own host is no record: never screened by, classified again", async () => {
  const { kv, dns, destinations } = setup({ "evil.example.com": ["93.184.215.14"] });
  const at = { resource: "inbox:home/feed", port: 443, savedAt: "2026-12-26T00:00:00.000Z" };
  for (const [host, record] of [
    ["evil.example.com", { class: "loopback", addresses: ["127.0.0.1"] }],
    ["evil.example.com", { class: "exact", addresses: ["192.168.1.20"] }],
    ["192.168.1.30", { class: "exact", addresses: ["127.0.0.1"] }],
    ["192.168.1.30", { class: "local", addresses: ["192.168.1.30"] }],
  ] as const) {
    kv.set("destinations.v1.inbox:home/feed", JSON.stringify({ ...at, host, ...record }));
    expect([host, destinations.state(feed(host))]).toEqual([host, { state: "unclassified" }]);
    expect([host, await destinations.screen(feed(host))]).toEqual([host, { refused: `${host}: waiting for its address` }]);
  }
  expect(dns.asked).toEqual([]);
  expect(await destinations.adopt(feed("evil.example.com"))).toMatchObject({ state: "classified", record: { class: "public", addresses: ["93.184.215.14"] } });
});

test("a record that cannot be read, or that names another resource, is no record: classified again, never trusted", async () => {
  const { kv, destinations } = setup({ "grafana.lan": ["192.168.1.20"] });
  const grafana = feed("grafana.lan", 3000);
  for (const raw of ["{", JSON.stringify({ resource: "inbox:home/feed", host: "grafana.lan", port: 3000, class: "any", addresses: ["0.0.0.0"], savedAt: "2026-12-26T00:00:00.000Z" }), JSON.stringify({ resource: "inbox:home/other", host: "grafana.lan", port: 3000, class: "exact", addresses: ["192.168.1.99"], savedAt: "2026-12-26T00:00:00.000Z" })]) {
    kv.set("destinations.v1.inbox:home/feed", raw);
    expect(destinations.state(grafana)).toEqual({ state: "unclassified" });
    expect(await destinations.screen(grafana)).toEqual({ refused: "grafana.lan: waiting for its address" });
    expect(await destinations.adopt(grafana)).toMatchObject({ state: "classified", record: { class: "local", addresses: ["192.168.1.20"] } });
  }
  destinations.forget(grafana.resource);
  expect(kv.rows.size).toBe(0);
});

test("doctor warns with each line; the records' key is declared, kept on a bot's deletion", () => {
  expect(destinationFindings({ destinations: ["inbox home/e: pinned to 192.168.1.20 at the upgrade: save it again if it moves"] })).toEqual([{ ok: true, warning: true, text: "inbox home/e: pinned to 192.168.1.20 at the upgrade: save it again if it moves" }]);
  expect(destinationFindings({})).toEqual([]);
  expect(KV_CATALOG.find((entry) => entry.prefix === "destinations.v1.")).toMatchObject({ scope: "workspace", forget: { kept: expect.any(String) } });
});
