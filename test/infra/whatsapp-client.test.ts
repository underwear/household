import { afterEach, expect, test } from "bun:test";
import { BufferJSON, makeEventBuffer, proto, type WASocket } from "baileys";
import { baileysClients, convert, errorStatus, WaWebVersion, type WhatsAppClientEvents, type WhatsAppSocketMaker } from "../../src/infra/whatsapp/client";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { WhatsAppStore } from "../../src/infra/whatsapp/store";

/** What the client does on the socket Baileys would give it, and what it hands Baileys. */
interface FakeSocket {
  ev: ReturnType<typeof makeEventBuffer>;
  config: Record<string, any>;
  sent: { chat: string; content: Record<string, unknown>; options?: Record<string, unknown> }[];
  reuploads: number;
  ended: number;
  loggedOut: number;
}

const quiet: any = { level: "silent", child: () => quiet, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const tick = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

const realSetTimeout = globalThis.setTimeout, realFetch = globalThis.fetch;
afterEach(() => { globalThis.setTimeout = realSetTimeout; globalThis.fetch = realFetch; });

/** A Baileys client over fake sockets; reconnect timers are kept, not run, until a test runs them. */
async function harness(options: { version?: [number, number, number]; lids?: Record<string, string>; groups?: Record<string, { id: string; subject?: string }>; send?: (chat: string, content: Record<string, unknown>) => unknown; onWhatsApp?: (phone: string) => unknown } = {}) {
  const real = new SqliteStore(":memory:").whatsapp;
  const calls: unknown[][] = [];
  const store = new Proxy(real, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function" || String(key).startsWith("auth")) return value;
      return (...args: unknown[]) => { calls.push([key, ...args]); return value.apply(target, args); };
    },
  }) as WhatsAppStore;
  const logs: string[] = [], heard: unknown[][] = [], asked: boolean[] = [];
  const timers: { run: () => void; delay: number }[] = [];
  globalThis.setTimeout = ((run: () => void, delay: number) => { timers.push({ run, delay }); return 0; }) as unknown as typeof setTimeout;
  const sockets: FakeSocket[] = [];
  const make: WhatsAppSocketMaker = config => {
    const fake: FakeSocket = { ev: makeEventBuffer(quiet), config: config as Record<string, any>, sent: [], reuploads: 0, ended: 0, loggedOut: 0 };
    sockets.push(fake);
    return {
      ev: fake.ev,
      signalRepository: { lidMapping: { getPNForLID: async (jid: string) => options.lids?.[jid] ?? null } },
      groupFetchAllParticipating: async () => options.groups ?? {},
      updateMediaMessage: async (m: unknown) => { fake.reuploads++; return m; },
      requestPairingCode: async () => "CODE1234",
      sendMessage: async (chat: string, content: Record<string, unknown>, opts?: Record<string, unknown>) => {
        fake.sent.push({ chat, content, ...(opts ? { options: opts } : {}) });
        return options.send ? options.send(chat, content) : { key: { remoteJid: chat, id: `S${fake.sent.length}`, fromMe: true }, messageTimestamp: 1, message: { conversation: "sent" } };
      },
      onWhatsApp: async (phone: string) => options.onWhatsApp?.(phone),
      logout: async () => { fake.loggedOut++; },
      end: () => { fake.ended++; },
    } as unknown as WASocket;
  };
  class Versions extends WaWebVersion {
    override async current(_now?: number, fresh = false) { asked.push(fresh); return options.version; }
  }
  const events: WhatsAppClientEvents = {
    qr: qr => heard.push(["qr", qr]),
    open: me => heard.push(["open", me]),
    status: (status, reason) => heard.push(["status", status, reason]),
    loggedOut: () => heard.push(["loggedOut"]),
    codeExpired: () => heard.push(["codeExpired"]),
  };
  const client = baileysClients(new Versions(), make)({ auth: "a1", connection: () => "c1", store, events, log: text => logs.push(text) });
  await tick();
  const sock = () => sockets.at(-1)!;
  const close = async (error?: unknown) => { sock().ev.emit("connection.update", { connection: "close", ...(error === undefined ? {} : { lastDisconnect: { error, date: new Date() } }) } as any); await tick(); };
  const boom = (statusCode: number, message = "stream errored") => Object.assign(new Error(message), { output: { statusCode } });
  const emit = async (event: string, data: unknown) => { sock().ev.emit(event as any, data as any); await tick(); };
  return { client, store, calls, logs, heard, asked, timers, sockets, sock, close, boom, emit };
}

test("the socket is asked for with the version known, Chrome's identity, full history and no online presence", async () => {
  const h = await harness({ version: [2, 3000, 7] });
  const config = h.sock().config;
  expect(config).toMatchObject({ version: [2, 3000, 7], syncFullHistory: true, markOnlineOnConnect: false, printQRInTerminal: false });
  expect(config.browser).toEqual(["Mac OS", "Chrome", expect.any(String)]);
  expect(await config.getMessage({})).toBeUndefined();
  expect(config.auth.creds).toBeDefined();
  expect(h.heard).toEqual([["status", "connecting", undefined]]);
  const none = await harness();
  expect("version" in none.sock().config).toBe(false);
});

test("Signal keys Baileys sets go to the store under their type and id; a null deletes one", async () => {
  const h = await harness();
  const keys = h.sock().config.auth.keys;
  const preKey = { public: new Uint8Array([1, 2]), private: new Uint8Array([3, 4]) };
  await keys.set({ "pre-key": { "1": preKey, "2": preKey }, session: { "34611222333.0": new Uint8Array([9]) } });
  const read = (key: string) => { const value = h.store.authGet("a1", key); return value === undefined ? undefined : JSON.parse(value, BufferJSON.reviver); };
  expect(read("pre-key-1")).toEqual({ public: Buffer.from([1, 2]), private: Buffer.from([3, 4]) });
  expect(read("pre-key-2")).toEqual({ public: Buffer.from([1, 2]), private: Buffer.from([3, 4]) });
  expect(read("session-34611222333.0")).toEqual(Buffer.from([9]));
  await keys.set({ "pre-key": { "1": null } });
  expect(h.store.authGet("a1", "pre-key-1")).toBeUndefined();
  expect(read("pre-key-2")).toBeDefined();
  // Another auth's keys are its own.
  expect(h.store.authGet("other", "pre-key-2")).toBeUndefined();
});

test("Baileys' logger stays quiet but for errors, which go to the log in words", async () => {
  const h = await harness();
  const logger = h.sock().config.logger;
  expect(logger.level).toBe("error");
  expect(logger.child({ a: 1 })).toBe(logger);
  logger.trace("t"); logger.debug("d"); logger.info("i"); logger.warn("w");
  logger.error({ any: 1 }, "with a message");
  logger.error(new Error("an error"));
  logger.error({ err: { message: "inside err" } });
  logger.error({ err: { message: 5 } });
  logger.error({ err: null });
  logger.error({ err: {} });
  logger.error({ other: 1 });
  logger.error("plain");
  logger.error(null);
  logger.error(undefined, "");
  expect(h.logs).toEqual([
    "whatsapp: with a message", "whatsapp: an error", "whatsapp: inside err", "whatsapp: 5", "whatsapp: ", "whatsapp: ",
    "whatsapp: [object Object]", "whatsapp: plain", "whatsapp: null", "whatsapp: ",
  ]);
});

test("a QR, then open: the device's identity, online, and the groups' names", async () => {
  const h = await harness({ groups: { "1-2@g.us": { id: "1-2@g.us", subject: "Family" }, "3-4@g.us": { id: "3-4@g.us" } } });
  await h.emit("connection.update", { qr: "2@qr" });
  h.sock().config.auth.creds.me = { id: "34600111222:5@s.whatsapp.net", name: "Igor" };
  await h.emit("connection.update", { connection: "open" });
  expect(h.heard.slice(1)).toEqual([["qr", "2@qr"], ["open", { jid: "34600111222@s.whatsapp.net", phone: "34600111222", name: "Igor" }], ["status", "online", undefined]]);
  expect(h.calls).toEqual([["upsertChat", "c1", "1-2@g.us", { name: "Family" }]]);
  // Open without a known identity: only the status.
  const bare = await harness();
  await bare.emit("connection.update", { connection: "open" });
  expect(bare.heard.slice(1)).toEqual([["status", "online", undefined]]);
});

test("each close is said once, named; only a logout ends the device; the rest backs off, a conflict for five minutes", async () => {
  const h = await harness();
  // Restart required (a new pairing): at once, not logged, no reason shown.
  await h.close(h.boom(515));
  expect(h.logs).toEqual([]);
  expect(h.heard.at(-1)).toEqual(["status", "offline", undefined]);
  expect(h.timers.map(t => t.delay)).toEqual([0]);
  h.timers[0]!.run();
  await tick();
  expect(h.sockets).toHaveLength(2);
  expect(h.asked).toEqual([false, false]);
  // A refused version: retried after two seconds, asking WhatsApp for the current one.
  await h.close(h.boom(405, "Connection Failure"));
  expect(h.logs.at(-1)).toBe("whatsapp: connection WhatsApp refused this client version (405); retrying");
  expect(h.heard.at(-1)).toEqual(["status", "offline", "WhatsApp refused this client version (405)"]);
  expect(h.timers.at(-1)!.delay).toBe(2_000);
  h.timers.at(-1)!.run();
  await tick();
  expect(h.asked).toEqual([false, false, true]);
  // An unnamed code keeps WhatsApp's message; a named one does not.
  await h.close(h.boom(499, "odd"));
  expect(h.heard.at(-1)).toEqual(["status", "offline", "closed (499): odd"]);
  expect(h.timers.at(-1)!.delay).toBe(4_000);
  // A close from a socket already replaced is not heard.
  const old = h.sock();
  h.timers.at(-1)!.run();
  await tick();
  const heard = h.heard.length;
  old.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: h.boom(401), date: new Date() } });
  await tick();
  expect(h.heard).toHaveLength(heard);
  // No status at all, or a status only as `status`: just "closed", with the error's message.
  await h.close(new Error("socket hang up"));
  expect(h.heard.at(-1)).toEqual(["status", "offline", "closed: socket hang up"]);
  expect(h.logs.at(-1)).toBe("whatsapp: connection closed: socket hang up; retrying");
  h.timers.at(-1)!.run(); await tick();
  await h.close(Object.assign(new Error("x"), { status: 401 }));
  expect(h.heard.at(-1)).toEqual(["status", "offline", "closed: x"]);
  h.timers.at(-1)!.run(); await tick();
  await h.close();
  expect(h.heard.at(-1)).toEqual(["status", "offline", "closed"]);
  expect(h.logs.at(-1)).toBe("whatsapp: connection closed; retrying");
  h.timers.at(-1)!.run(); await tick();
  // A status that is not a number (Boom always makes it one) is no status: retried, unnamed.
  await h.close({ output: { statusCode: "405" } });
  expect(h.heard.at(-1)).toEqual(["status", "offline", "closed"]);
  h.timers.at(-1)!.run(); await tick();
  expect(h.asked.at(-1)).toBe(false); // only a numeric 405 asks again
  // Backing off doubles up to five minutes.
  for (let i = 0; i < 4; i++) { await h.close(h.boom(408)); h.timers.at(-1)!.run(); await tick(); }
  expect(h.timers.slice(1).map(t => t.delay)).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000]);
  // Open resets the backoff.
  await h.emit("connection.update", { connection: "open" });
  await h.close(h.boom(408));
  expect(h.timers.at(-1)!.delay).toBe(2_000);
  expect(h.logs.at(-1)).toBe("whatsapp: connection the connection timed out (408); retrying");
  h.timers.at(-1)!.run(); await tick();
  // Another session took over: said, and retried after five minutes.
  await h.close(h.boom(440, "conflict"));
  expect(h.logs.slice(-2)).toEqual(["whatsapp: connection another session took over this linked device (440); retrying", "whatsapp: a restored backup or another Household may still run this linked device"]);
  expect(h.timers.at(-1)!.delay).toBe(300_000);
  h.timers.at(-1)!.run(); await tick();
  // A logout: offline, logged out, no retry, and the client is closed.
  const timers = h.timers.length;
  await h.close(h.boom(401, "Connection Failure"));
  expect(h.logs.at(-1)).toBe("whatsapp: connection WhatsApp logged this device out (401); the device must be paired again");
  expect(h.heard.slice(-2)).toEqual([["status", "offline", undefined], ["loggedOut"]]);
  expect(h.timers).toHaveLength(timers);
  expect(() => h.client.requestPairingCode("34600")).toThrow("This WhatsApp connection is closed");
  expect(h.heard.some(e => e[0] === "codeExpired")).toBe(false);
});

test("a pairing code dies with the socket it was asked on, unless that socket opened or only restarts", async () => {
  const h = await harness();
  expect(await h.client.requestPairingCode("34600111222")).toBe("CODE1234");
  await h.close(h.boom(515));
  expect(h.heard.some(e => e[0] === "codeExpired")).toBe(false);
  h.timers.at(-1)!.run(); await tick();
  h.sock().config.auth.creds.me = { id: "34600111222@s.whatsapp.net" };
  await h.close(h.boom(408));
  expect(h.heard.at(-1)).toEqual(["codeExpired"]);
  expect("me" in h.sock().config.auth.creds).toBe(false);
  h.timers.at(-1)!.run(); await tick();
  await h.close(h.boom(408));
  expect(h.heard.filter(e => e[0] === "codeExpired")).toHaveLength(1); // asked once, expired once
  const opened = await harness();
  await opened.client.requestPairingCode("34600111222");
  await opened.emit("connection.update", { connection: "open" });
  await opened.close(opened.boom(408));
  expect(opened.heard.some(e => e[0] === "codeExpired")).toBe(false);
});

const KEY = { remoteJid: "34611222333@s.whatsapp.net", fromMe: false, id: "M1" };
const IMAGE = { mediaKey: new Uint8Array(32).fill(1), directPath: "/v/t62/abc.enc?ccb=11", mimetype: "image/jpeg", fileLength: 2048, caption: "look" };

test("incoming messages: text, media, an edit and a deletion are kept; a reaction, a status, a newsletter and malformed ones are not", async () => {
  const h = await harness();
  // The deleted image's file is fetched to keep it: WhatsApp's host is not reached here.
  globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  await h.emit("messages.upsert", {
    type: "notify",
    messages: [
      { key: KEY, messageTimestamp: 10, message: { conversation: "hi" } },
      null,
      { key: { ...KEY, id: "M2" }, messageTimestamp: 11, message: { imageMessage: IMAGE } },
      { key: { ...KEY, id: "M3" }, messageTimestamp: 12, message: { reactionMessage: { key: KEY, text: "👍" } } },
      { key: { ...KEY, remoteJid: "status@broadcast", id: "M4" }, messageTimestamp: 13, message: { conversation: "story" } },
      { key: { ...KEY, remoteJid: "123@newsletter", id: "M5" }, messageTimestamp: 13, message: { conversation: "news" } },
      { key: { ...KEY, id: "M6" }, messageTimestamp: 14 },
      { key: { ...KEY, id: undefined }, message: { conversation: "no id" } },
      { message: { conversation: "no key" } },
      { key: { ...KEY, id: "E1" }, messageTimestamp: 20, message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, key: { id: "M1" }, editedMessage: { conversation: "hi!" } } } },
      { key: { ...KEY, id: "D1" }, messageTimestamp: 21, message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { id: "M2" } } } },
    ],
  });
  await tick(20);
  // Two skipped (the null message, the one with no key), in the runtime's own words after the prefix.
  expect(h.logs).toHaveLength(3);
  for (const line of h.logs.slice(0, 2)) expect(line).toStartWith("whatsapp: a message was skipped: ");
  expect(h.logs[2]).toBe("whatsapp: a deleted message's file could not be kept: offline");
  const anna = KEY.remoteJid;
  expect(h.calls.map(c => c[0])).toEqual(["addMessages", "addMessages", "editMessage", "editMessage", "fileBytes"]);
  expect(h.calls[0]).toEqual(["addMessages", "c1", [{ chat: anna, id: "M1", fromMe: false, at: 10, kind: "text", text: "hi", sender: anna }]]);
  const media = (h.calls[1]![2] as Record<string, unknown>[])[0]!;
  expect(media).toMatchObject({ chat: anna, id: "M2", fromMe: false, at: 11, kind: "image", text: "look", sender: anna, media: { mimetype: "image/jpeg", size: 2048 } });
  expect(JSON.parse(media.raw as string, BufferJSON.reviver).message.imageMessage.directPath).toBe(IMAGE.directPath);
  expect(h.calls[2]).toEqual(["editMessage", "c1", anna, "M1", { text: "hi!", at: 20 }, { fromMe: false, sender: anna }]);
  expect(h.calls[3]).toEqual(["editMessage", "c1", anna, "M2", { deleted: 21 }, { fromMe: false, sender: anna }]);
  // Nothing to take, and nothing broken: no messages at all, or none in the event.
  const before = h.calls.length;
  // (Baileys' own emit then throws on no event at all: that is Baileys, after the client took nothing.)
  for (const none of [undefined, null]) expect(() => h.sock().ev.emit("messages.upsert", none as any)).toThrow();
  await h.emit("messages.upsert", { type: "notify" });
  await h.emit("messages.upsert", { type: "notify", messages: null });
  expect(h.calls).toHaveLength(before);
});

test("history: contacts, chats and messages, malformed entries skipped; updates and LID mappings fold into numbers", async () => {
  const h = await harness({ lids: { "77@lid": "34633000000:3@s.whatsapp.net" } });
  await h.emit("messaging-history.set", {
    contacts: [null, {}, { id: "34611222333@s.whatsapp.net", name: "Anna", notify: "A" }, { id: "1-2@g.us", name: "Group" }, { id: "88@lid", phoneNumber: "34644000000@s.whatsapp.net", verifiedName: "Shop" }, { id: "77@lid", notify: "Lidded" }],
    chats: [null, {}, { id: "status@broadcast" }, { id: "1-2@g.us", name: "Family", conversationTimestamp: 50 }, { id: "34611222333@s.whatsapp.net", lastMessageRecvTimestamp: 40 }, { id: "77@lid" }, { id: "99@lid", pnJid: "34655000000@s.whatsapp.net", conversationTimestamp: { low: 7, high: 0, unsigned: true } }],
    messages: [{ key: { remoteJid: "1-2@g.us", participant: "77@lid", fromMe: false, id: "G1" }, messageTimestamp: 30, message: { extendedTextMessage: { text: "yes", contextInfo: { stanzaId: "Q" } } } }],
    isLatest: true,
  });
  expect(h.calls.filter(c => c[0] !== "mergeJid")).toEqual([
    ["upsertContact", "c1", { jid: "34611222333@s.whatsapp.net", name: "Anna", notify: "A", phone: "34611222333@s.whatsapp.net" }],
    ["upsertContact", "c1", { jid: "34644000000@s.whatsapp.net", name: "Shop", phone: "34644000000@s.whatsapp.net" }],
    ["upsertContact", "c1", { jid: "34633000000@s.whatsapp.net", notify: "Lidded" }],
    ["upsertChat", "c1", "1-2@g.us", { name: "Family", last: 50 }],
    ["upsertChat", "c1", "34611222333@s.whatsapp.net", { last: 40 }],
    ["upsertChat", "c1", "34633000000@s.whatsapp.net", {}],
    ["upsertChat", "c1", "34655000000@s.whatsapp.net", { last: 7 }],
    ["addMessages", "c1", [{ chat: "1-2@g.us", id: "G1", fromMe: false, at: 30, kind: "text", text: "yes", sender: "34633000000@s.whatsapp.net", quoted: "Q" }]],
  ]);
  expect(h.calls.filter(c => c[0] === "mergeJid")).toEqual([["mergeJid", "c1", "77@lid", "34633000000@s.whatsapp.net"]]); // once
  h.calls.length = 0;
  await h.emit("messaging-history.set", undefined);
  await h.emit("messaging-history.set", { contacts: null, chats: null, messages: null });
  expect(h.calls).toEqual([]);
  await h.emit("chats.upsert", [{ id: "5-6@g.us", name: "Club" }]);
  await h.emit("chats.update", [{ id: "5-6@g.us", conversationTimestamp: 60 }, null]);
  await h.emit("contacts.upsert", [{ id: "34677000000@s.whatsapp.net", notify: "Bo" }]);
  await h.emit("contacts.update", [{ id: "34677000000@s.whatsapp.net", name: "Bob" }, { name: "no id" }]);
  await h.emit("lid-mapping.update", { lid: "55:2@lid", pn: "34688000000:2@s.whatsapp.net" });
  await h.emit("lid-mapping.update", { lid: "56@lid" });
  expect(h.calls).toEqual([
    ["upsertChat", "c1", "5-6@g.us", { name: "Club" }],
    ["upsertChat", "c1", "5-6@g.us", { last: 60 }],
    ["upsertContact", "c1", { jid: "34677000000@s.whatsapp.net", notify: "Bo", phone: "34677000000@s.whatsapp.net" }],
    ["upsertContact", "c1", { jid: "34677000000@s.whatsapp.net", name: "Bob", phone: "34677000000@s.whatsapp.net" }],
    ["mergeJid", "c1", "55@lid", "34688000000@s.whatsapp.net"],
  ]);
});

test("after the end, nothing more is taken", async () => {
  const h = await harness();
  h.client.end();
  await h.emit("messages.upsert", { messages: [{ key: KEY, messageTimestamp: 10, message: { conversation: "hi" } }] });
  await h.emit("chats.upsert", [{ id: "5-6@g.us", name: "Club" }]);
  expect(h.calls).toEqual([]);
  expect(h.sock().ended).toBe(1);
  expect(() => h.client.requestPairingCode("1")).toThrow("This WhatsApp connection is closed");
});

test("sending: text with a quote, files by kind, reactions, and a send WhatsApp does not confirm", async () => {
  let answer: unknown;
  const h = await harness({ send: (chat, content) => answer === undefined ? { key: { remoteJid: chat, id: "S1", fromMe: true }, messageTimestamp: 1, message: { conversation: String(content.text ?? "") } } : answer, onWhatsApp: phone => phone === "1" ? [{ exists: true, jid: "1:4@s.whatsapp.net" }] : phone === "2" ? [{ exists: false, jid: "2@s.whatsapp.net" }] : undefined });
  expect(await h.client.sendText("1-2@g.us", "yes", { chat: "1-2@g.us", id: "Q", fromMe: false, sender: "3@s.whatsapp.net", text: "q?" })).toEqual({ id: "S1" });
  expect(h.sock().sent[0]).toEqual({ chat: "1-2@g.us", content: { text: "yes" }, options: { quoted: { key: { remoteJid: "1-2@g.us", id: "Q", fromMe: false, participant: "3@s.whatsapp.net" }, message: { conversation: "q?" } } } });
  await h.client.sendText("3@s.whatsapp.net", "dm", { chat: "3@s.whatsapp.net", id: "Q2", fromMe: true, sender: "3@s.whatsapp.net" });
  expect(h.sock().sent[1]!.options).toEqual({ quoted: { key: { remoteJid: "3@s.whatsapp.net", id: "Q2", fromMe: true }, message: { conversation: "" } } });
  await h.client.sendText("3@s.whatsapp.net", "plain");
  expect(h.sock().sent[2]).toEqual({ chat: "3@s.whatsapp.net", content: { text: "plain" } });
  const bytes = new Uint8Array([1, 2]);
  for (const mimetype of ["image/png", "image/svg+xml", "video/mp4", "audio/ogg", "application/pdf"]) await h.client.sendFile("3@s.whatsapp.net", { bytes, name: "f", mimetype }, "cap");
  const contents = h.sock().sent.slice(3).map(s => s.content);
  expect(contents.map(c => Object.keys(c))).toEqual([["image", "caption"], ["document", "mimetype", "fileName", "caption"], ["video", "caption"], ["audio", "mimetype"], ["document", "mimetype", "fileName", "caption"]]);
  expect(contents[0]).toEqual({ image: Buffer.from(bytes), caption: "cap" });
  expect(contents[1]).toEqual({ document: Buffer.from(bytes), mimetype: "image/svg+xml", fileName: "f", caption: "cap" });
  expect(contents[3]).toEqual({ audio: Buffer.from(bytes), mimetype: "audio/ogg" });
  await h.client.react("1-2@g.us", { chat: "1-2@g.us", id: "Q", fromMe: false, sender: "3@s.whatsapp.net" }, "👍");
  expect(h.sock().sent.at(-1)).toEqual({ chat: "1-2@g.us", content: { react: { text: "👍", key: { remoteJid: "1-2@g.us", id: "Q", fromMe: false, participant: "3@s.whatsapp.net" } } } });
  expect(await h.client.resolve("1")).toBe("1@s.whatsapp.net");
  expect(await h.client.resolve("2")).toBeUndefined();
  expect(await h.client.resolve("3")).toBeUndefined();
  answer = null;
  await expect(h.client.sendText("3@s.whatsapp.net", "lost")).rejects.toThrow("WhatsApp did not confirm the message");
  answer = { key: { remoteJid: "3@s.whatsapp.net", fromMe: true } };
  await expect(h.client.sendText("3@s.whatsapp.net", "lost")).rejects.toThrow("WhatsApp did not confirm the message");
  await tick();
  // What was sent is kept like what was received.
  expect(h.calls.filter(c => c[0] === "addMessages").map(c => (c[2] as { id: string; fromMe: boolean }[])[0]!.id)).toEqual(["S1", "S1", "S1", "S1", "S1", "S1", "S1", "S1"]);
});

test("a file WhatsApp no longer has is asked for again once, on 404 or 410 (as `status` first, else Boom's `output.statusCode`)", async () => {
  const raw = JSON.stringify({ key: KEY, message: { imageMessage: IMAGE } }, BufferJSON.replacer);
  const cases: [string, () => Promise<Response>, number, number][] = [
    ["404", async () => new Response(null, { status: 404 }), 1, 2],
    ["410", async () => new Response(null, { status: 410 }), 1, 2],
    ["500", async () => new Response(null, { status: 500 }), 0, 1],
    ["status 404", async () => { throw Object.assign(new Error("gone"), { status: 404 }); }, 1, 2],
    ["status \"404\"", async () => { throw Object.assign(new Error("gone"), { status: "404" }); }, 0, 1],
    ["status 500 before output 404", async () => { throw Object.assign(new Error("gone"), { status: 500, output: { statusCode: 404 } }); }, 0, 1],
    ["status null, output 410", async () => { throw Object.assign(new Error("gone"), { status: null, output: { statusCode: 410 } }); }, 1, 2],
    ["no status", async () => { throw new Error("offline"); }, 0, 1],
  ];
  for (const [name, answer, reuploads, fetches] of cases) {
    const h = await harness();
    let fetched = 0;
    globalThis.fetch = (async () => { fetched++; return answer(); }) as unknown as typeof fetch;
    await expect(h.client.download(raw)).rejects.toThrow();
    expect([name, h.sock().reuploads, fetched]).toEqual([name, reuploads, fetches]);
  }
  globalThis.fetch = realFetch;
  const h = await harness();
  await expect(h.client.download(JSON.stringify({ key: KEY, message: { imageMessage: { ...IMAGE, directPath: "//evil" } } }))).rejects.toThrow("This message has no file WhatsApp can serve");
});

test("an error's status is Boom's numeric `output.statusCode`, or none", () => {
  expect(errorStatus(Object.assign(new Error("x"), { output: { statusCode: 401 } }))).toBe(401);
  for (const error of [undefined, null, "401", 401, new Error("x"), { status: 401 }, { output: null }, { output: { statusCode: "401" } }]) expect(errorStatus(error)).toBeUndefined();
});

test("convert turns each kind into its text", () => {
  const at = (message: Record<string, unknown>) => convert({ key: KEY, messageTimestamp: 1, message } as any);
  expect(at({ locationMessage: { name: "Home", address: "Street 1", degreesLatitude: 41.3, degreesLongitude: 2.1 } })).toMatchObject({ message: { kind: "location", text: "Home · Street 1 · 41.3,2.1" } });
  expect(at({ liveLocationMessage: { degreesLatitude: 0, degreesLongitude: 0 } })).toMatchObject({ message: { kind: "location", text: "0,0" } });
  expect(at({ locationMessage: {} })).toMatchObject({ message: { kind: "location", text: "" } });
  expect(at({ contactMessage: { displayName: "Anna" } })).toMatchObject({ message: { kind: "contact", text: "Anna" } });
  expect(at({ contactsArrayMessage: { contacts: [{ displayName: "A" }, { displayName: "B" }] } })).toMatchObject({ message: { kind: "contact", text: "A, B" } });
  expect(at({ contactsArrayMessage: {} })).toMatchObject({ message: { kind: "contact", text: "" } });
  expect(at({ pollCreationMessage: { name: "Lunch?", options: [{ optionName: "Yes" }, { optionName: "No" }] } })).toMatchObject({ message: { kind: "poll", text: "Lunch?\n• Yes\n• No" } });
  expect(at({ pollCreationMessageV3: { name: "Q" } })).toMatchObject({ message: { kind: "poll", text: "Q" } });
  expect(at({ videoMessage: { caption: "clip", seconds: 12, mimetype: "video/mp4", contextInfo: { stanzaId: "Q" } } })).toMatchObject({ message: { kind: "video", text: "clip", quoted: "Q", media: { mimetype: "video/mp4", seconds: 12 } } });
  expect(at({ documentMessage: { fileName: "a.pdf", mimetype: "application/pdf", fileLength: { low: 10, high: 0, unsigned: true } } })).toMatchObject({ message: { kind: "document", text: "", media: { fileName: "a.pdf", mimetype: "application/pdf", size: 10 } } });
  expect(at({ stickerMessage: {} })).toMatchObject({ message: { kind: "sticker", text: "", media: {} } });
  expect(at({ audioMessage: { seconds: 0 } })).toMatchObject({ message: { kind: "audio", media: {} } });
  expect(at({ extendedTextMessage: {} })).toMatchObject({ message: { kind: "text", text: "" } });
  expect(at({ buttonsMessage: { contentText: "x" } })).toBeUndefined();
  expect(at({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING, key: { id: "X" } } })).toBeUndefined();
  expect(at({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, key: { id: "X" }, editedMessage: { imageMessage: { caption: "" } } } })).toMatchObject({ edit: { change: { text: "" } } });
  expect(at({ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, key: { id: "X" }, editedMessage: { imageMessage: {} } } })).toBeUndefined();
  // An edit or deletion in a group with no known sender is nobody's.
  expect(convert({ key: { ...KEY, remoteJid: "1-2@g.us" }, message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { id: "X" } } } } as any)).toBeUndefined();
  expect(convert({ key: { ...KEY, remoteJid: "1-2@g.us", fromMe: true }, message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { id: "X" } } } } as any)).toMatchObject({ edit: { by: { fromMe: true } } });
});
