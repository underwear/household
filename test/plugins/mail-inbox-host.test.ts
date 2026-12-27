import { afterEach, beforeAll, expect, test } from "bun:test";
import { createServer as createTLSServer, type TLSSocket } from "node:tls";
import { readFileSync } from "node:fs";
import { createServer as createTCPServer } from "node:net";
import { join } from "node:path";
import type { House } from "../../src/core/household";
import { houseInboxSchema, type HouseInbox } from "../../src/core/house-inboxes";
import { knownInboxKind } from "../../src/core/inbox-kinds";
import { InboxDestinations } from "../../src/app/inbox-destinations";
import { householdPorts, OwnerDestinations } from "../../src/app/owner-destinations";
import { PluginProcesses } from "../../src/app/plugin-processes";
import { PortBook, pluginsDir } from "../../src/app/plugin-host";
import { runScript, runsDir, type RunSpec } from "../../src/infra/plugin-process";
import { runCommand } from "../../src/infra/process";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fakeClock, tempDir, waitFor } from "../helpers";
import { inboxHostKit } from "./inbox-host-kit";

/*
 * Plugin Mail's mailbox sources in a plugin host beside plugin Inboxes, over core's `HouseInboxes` and its owner
 * destinations (P5.9a): a mailbox inbox is read by the plugin's program through `ctx.process`, connecting to the address
 * the inbox's record pins (its name never resolved by the script, TLS checked by the name); a name that rebinds onto this
 * computer between core's check and the run is refused by the run's own screen, nothing started; with Mail off, its
 * inboxes are not checked and say so, their settings and events kept, the others checked; on again it goes on from where
 * it stopped; and the inboxes' plugin never receives the mailbox's password.
 */

const PYTHON = Bun.which("python3");
const PASSWORD = "imap-password-77";
let certificate: string, key: string;
beforeAll(async () => {
  const dir = tempDir();
  const keyPath = join(dir, "key.pem"), certPath = join(dir, "cert.pem");
  const made = await runCommand(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,DNS:imap.example.com"]);
  expect(made.ok).toBe(true);
  certificate = readFileSync(certPath, "utf8");
  key = readFileSync(keyPath, "utf8");
});

const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/** A fake IMAP server on 127.0.0.1 (TLS from the start), holding `messages`; every command it was sent. */
async function imapServer(messages: string[], listen = "127.0.0.1") {
  const commands: string[] = [];
  const server = createTLSServer({ key, cert: certificate }, (socket: TLSSocket) => {
    socket.on("error", () => {});
    socket.write("* OK IMAP4rev1 ready\r\n");
    let buffered = "";
    socket.on("data", (data) => {
      buffered += data.toString();
      for (;;) {
        const end = buffered.indexOf("\r\n"); if (end < 0) break;
        const line = buffered.slice(0, end); buffered = buffered.slice(end + 2);
        commands.push(line);
        const [tag, command, ...args] = line.split(" ");
        const ok = () => socket.write(`${tag} OK completed\r\n`);
        if (command === "CAPABILITY") { socket.write("* CAPABILITY IMAP4rev1\r\n"); ok(); }
        else if (command === "LOGIN") ok();
        else if (command === "EXAMINE") { socket.write(`* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY 7] stable\r\n`); ok(); }
        else if (command === "UID" && args[0] === "SEARCH") { socket.write("* SEARCH " + messages.map((_, i) => i + 1).join(" ") + "\r\n"); ok(); }
        else if (command === "UID" && args[0] === "FETCH") { const n = Number(args[1]), raw = messages[n - 1]!; socket.write(`* ${n} FETCH (UID ${n} BODY[]<0> {${Buffer.byteLength(raw)}}\r\n${raw})\r\n`); ok(); }
        else if (command === "LOGOUT") socket.end(`* BYE\r\n${tag} OK logout\r\n`);
        else socket.write(`${tag} BAD unsupported\r\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, listen, resolve));
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { port: (server.address() as { port: number }).port, commands };
}

const message = (subject: string) => `Subject: ${subject}\r\nFrom: sender@example.com\r\n\r\nbody of ${subject}`;
const inbox = (host: string, port: number, name = "mail"): HouseInbox => houseInboxSchema.parse({ name, title: "Mail", channel: "1", pets: ["alice"], intervalSeconds: 60, initial: "latest", source: { kind: "imap", host, port, username: "me@example.com", password: PASSWORD, tlsCertificate: certificate } });
const work = (inboxes: HouseInbox[]): House => ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "alice" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes });

/** The host with Inboxes and Mail, its runs through Household's `PluginProcesses`, its owner destinations resolving by `answers`. */
function setup(inboxes: HouseInbox[], answers: (host: string) => string[] = () => ["93.184.215.24"], spy?: (value: unknown) => void) {
  const store = new SqliteStore(":memory:");
  stops.push(() => store.close());
  const owner = new OwnerDestinations({ kv: store, resolve: async (host) => answers(host), own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const destinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer: { fetch: async () => new Response("no"), socket: () => { throw new Error("no"); } } });
  const spawned: RunSpec[] = [];
  const processes = new PluginProcesses({ root: runsDir(pluginsDir(tempDir())), python: PYTHON ?? undefined, run: (spec) => { spawned.push(spec); return runScript(spec); } });
  const kit = inboxHostKit({ houses: [work(inboxes)], options: { destinations }, mail: { processes }, ...(spy ? { spy } : {}) });
  return { kit, destinations, spawned };
}
const viewOf = (kit: ReturnType<typeof setup>["kit"], name = "mail") => kit.inboxes.list("work").find((each) => each.inbox.name === name)!;
const connectOf = (spec: RunSpec) => (JSON.parse(spec.stdin) as { household: { connect: unknown[] } }).household.connect;

test.if(!!PYTHON)("a mailbox inbox is read by plugin Mail's program, connecting to the address its record pins; what it reads reaches the channel", async () => {
  const server = await imapServer([message("Old mail")]);
  const mail = inbox("localhost", server.port);
  const { kit, destinations, spawned } = setup([mail]);
  await destinations.save("work", mail);
  await kit.start();
  expect(kit.host.list().find((each) => each.id === "mail")?.state).toBe("active");
  await kit.inboxes.run("work", "mail");
  expect(kit.posted.map((each) => each.item.title)).toEqual(["Old mail"]);
  expect(spawned.map(connectOf)).toEqual([[{ host: "localhost", port: server.port, address: "127.0.0.1", addresses: ["127.0.0.1", "0:0:0:0:0:0:0:1"] }]]);
  // Nothing of the connection in what the bots get.
  expect(JSON.stringify(kit.posted)).not.toContain(PASSWORD);
  expect(server.commands.some((line) => line.includes("LOGIN"))).toBe(true);
});

test.if(!!PYTHON)("a name that rebinds onto this computer between core's check and the run: the run's screen refuses it, nothing started; the owner reads why, the bots don't", async () => {
  let lookups = 0;
  // Public at the save and at core's check before the source runs; this computer at the run's own screen.
  const mail = inbox("imap.example.com", 993);
  const { kit, destinations, spawned } = setup([mail], () => (++lookups <= 2 ? ["93.184.215.24"] : ["127.0.0.1"]));
  await destinations.save("work", mail);
  await kit.start();
  const view = await kit.inboxes.run("work", "mail");
  expect(spawned).toHaveLength(0);
  expect(view.status.error).toContain("imap.example.com now resolves to an address outside the internet");
  expect(lookups).toBe(3);
  expect(kit.posted).toEqual([]);
});

test.if(!!PYTHON)("Mail off: its inboxes not checked and said so, their settings kept, Test connection refused with the words, the others checked; on again it goes on from its cursor, nothing twice", async () => {
  const messages = [message("First")];
  const server = await imapServer(messages);
  const mail = inbox("localhost", server.port);
  const { kit, destinations, spawned } = setup([mail]);
  await destinations.save("work", mail);
  await kit.start();
  await kit.inboxes.run("work", "mail");
  expect(kit.posted.map((each) => each.item.title)).toEqual(["First"]);
  await kit.setPlugin("mail", false);
  expect(kit.host.list().find((each) => each.id === "mail")?.state).toBe("disabled");
  await waitFor(() => viewOf(kit).status.unavailable !== undefined, 2_000);
  expect(viewOf(kit).status.unavailable).toContain("it needs plugin Mail, which is off (Settings → Plugins, or `house plugin enable mail`); its settings and events are kept");
  await expect(kit.inboxes.test(mail, "work")).rejects.toThrow("Not checked: it needs plugin Mail, which is off");
  const runs = spawned.length;
  await expect(kit.inboxes.run("work", "mail")).rejects.toThrow("unavailable now");
  expect(spawned).toHaveLength(runs);
  // On again: from its cursor (the old message not again), the new one once.
  messages.push(message("Second"));
  await kit.setPlugin("mail", true);
  await kit.inboxes.run("work", "mail");
  expect(kit.posted.map((each) => each.item.title)).toEqual(["First", "Second"]);
});

test.if(!!PYTHON)("the inboxes' plugin never receives the mailbox's password: a spy on every value core hands it", async () => {
  const server = await imapServer([message("Secret mail")]);
  const mail = inbox("localhost", server.port);
  const seen: unknown[] = [];
  const { kit, destinations } = setup([mail], undefined, (value) => seen.push(value));
  await destinations.save("work", mail);
  await kit.start();
  await kit.inboxes.run("work", "mail");
  expect(kit.posted.map((each) => each.item.title)).toEqual(["Secret mail"]);
  const text = JSON.stringify(seen);
  expect(text.length).toBeGreaterThan(10);
  for (const secret of [PASSWORD, "me@example.com", "localhost"]) expect([secret, text.includes(secret)]).toEqual([secret, false]);
});

test.if(!!PYTHON)("Test connection of an unsaved draft: the program runs against the draft's own classification, pinned", async () => {
  const server = await imapServer([message("Draft mail")]);
  const draft = inbox("localhost", server.port, "draft");
  const { kit, spawned } = setup([]);
  await kit.start();
  const tested = await kit.inboxes.test(draft, "work");
  expect(tested.count).toBe(0);
  expect(spawned.map(connectOf)).toEqual([[{ host: "localhost", port: server.port, address: "127.0.0.1", addresses: ["127.0.0.1", "0:0:0:0:0:0:0:1"] }]]);
});

/** Whether this computer listens on IPv6's loopback (some CI containers have none). */
const IPV6 = await new Promise<boolean>((resolve) => {
  const probe = createTCPServer();
  probe.once("error", () => resolve(false));
  probe.listen(0, "::1", () => probe.close(() => resolve(true)));
});

test.skipIf(!PYTHON || !IPV6)("a bridge on IPv6's loopback alone, saved as localhost: Household hands over both loopback addresses, the program reaches it through a poll and through Test connection", async () => {
  const server = await imapServer([message("Over IPv6")], "::1");
  const mail = inbox("localhost", server.port);
  const { kit, destinations, spawned } = setup([mail]);
  await destinations.save("work", mail);
  await kit.start();
  await kit.inboxes.run("work", "mail");
  expect(kit.posted.map((each) => each.item.title)).toEqual(["Over IPv6"]);
  expect((await kit.inboxes.test({ ...mail, name: "draft" }, "work")).count).toBe(0);
  expect(spawned.map(connectOf)).toEqual([0, 1].map(() => [{ host: "localhost", port: server.port, address: "127.0.0.1", addresses: ["127.0.0.1", "0:0:0:0:0:0:0:1"] }]));
});
