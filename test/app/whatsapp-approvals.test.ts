// WhatsApp changes as stored approvals (P2.8): asked for approval, one is carried out by name from its record (its
// basis, a file's bytes its blob), whatever run decides it; nothing of the call that asked is used.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { ApprovalService, NOT_WHAT_WAS_SHOWN } from "../../src/app/approvals";
import { ConnectorWrites, type ApprovalCardHooks, type ConnectorWriteApproval, type ConnectorWriteView } from "../../src/app/connector-writes";
import { WhatsAppConnectors } from "../../src/app/whatsapp-connectors";
import type { House } from "../../src/core/household";
import { ApprovalBlobStore } from "../../src/infra/approval-blob-store";
import { basisBlobs, runLineageFile } from "../../src/infra/approval-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { WhatsAppNotConnected, type WhatsAppClient, type WhatsAppClientOptions } from "../../src/infra/whatsapp/client";
import { WHATSAPP_APPROVAL_OPERATIONS, type WhatsAppWire } from "../../src/infra/whatsapp/operations";
import { tempDir, waitFor } from "../helpers";

const caller = { house: "home", pet: "alice" };
const house: House = { name: "home", pets: [{ name: "alice" }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
const ME = { jid: "34600111222@s.whatsapp.net", phone: "34600111222", name: "Igor" };
const MUM = "34611222333@s.whatsapp.net";
/** How a call ended within `ms`: its value or error, or "still waiting" (a call that never ends fails fast). */
const within = <T>(call: Promise<T>, ms = 2000): Promise<T | Error | "still waiting"> =>
  Promise.race([call.catch((error: Error) => error), Bun.sleep(ms).then(() => "still waiting" as const)]);
/** What the linked device was asked to do, as the fake records it. */
type Sent = { call: string; chat: string; text?: string; quoted?: unknown; file?: { name: string; mimetype: string; bytes: number[] }; caption?: string; target?: unknown; emoji?: string };
/** How the fake device answers a send: it sent (the default), or a test's own way. */
type Behavior = () => Promise<{ id: string } | undefined>;

/** One run of Household over the files in `dir`: its records, blobs, approvals' service and WhatsApp accounts. */
function run(dir: string, approval?: ConnectorWriteApproval) {
  const store = new SqliteStore(join(dir, "household.db")), blobs = new ApprovalBlobStore(join(dir, "approval-blobs.db"));
  const service = new ApprovalService({ store: store.approvals, blobs: () => blobs });
  const writes = new ConnectorWrites(store, approval ?? { ask: () => new Promise(() => {}) }, Date.now, 600_000, () => "life-1", undefined, service);
  const sent: Sent[] = [], clients: WhatsAppClientOptions[] = [], lookups: string[] = [];
  let behavior: Behavior = async () => ({ id: `sent-${sent.length}` });
  let lookup: (phone: string) => Promise<string | undefined> = async (phone) => `${phone}@s.whatsapp.net`;
  const factory = (options: WhatsAppClientOptions): WhatsAppClient => {
    clients.push(options);
    return {
      requestPairingCode: async () => "ABCD1234",
      sendText: async (chat, text, quoted) => { sent.push({ call: "sendText", chat, text, ...(quoted ? { quoted } : {}) }); const answer = await behavior(); if (!answer) throw new Error("WhatsApp did not confirm the message"); return answer; },
      sendFile: async (chat, file, caption) => { sent.push({ call: "sendFile", chat, file: { name: file.name, mimetype: file.mimetype, bytes: [...file.bytes] }, ...(caption !== undefined ? { caption } : {}) }); const answer = await behavior(); if (!answer) throw new Error("no"); return answer; },
      react: async (chat, target, emoji) => { sent.push({ call: "react", chat, target, emoji }); await behavior(); },
      resolve: async (phone) => { lookups.push(phone); return lookup(phone); },
      download: async () => new Uint8Array(),
      logout: async () => {},
      end: () => {},
    };
  };
  const outbox = new Map([["outbox/plan.pdf", new Uint8Array([1, 2, 3])]]);
  const files = { read: async (_c: unknown, path: string) => { const bytes = outbox.get(path); if (!bytes) throw new Error("gone"); return bytes; }, save: async () => "" };
  const whatsapp = new WhatsAppConnectors(store, { data: store.whatsapp, files, writes, factory, incarnation: () => "life-1" });
  whatsapp.setHouses([house]);
  const lineage = runLineageFile(join(dir, "approvals.run"));
  /** The start's claim, as the daemon makes it, with WhatsApp's operations declared. */
  const claim = () => {
    const claimed = store.approvals.claimStart({
      lineage, now: Date.now(), provider: (provider) => provider === "connector:whatsapp",
      operation: (provider, operation, version) => WHATSAPP_APPROVAL_OPERATIONS.some((each) => each.provider === provider && each.id === operation && each.version === version),
      blobs: (record) => blobs.holds(record.id, basisBlobs(record)),
    });
    service.keep(claimed.kept);
    return claimed;
  };
  /** Pairs the phone (a first run), its bot asking first; the connection's id. */
  const connect = async () => {
    const p = whatsapp.begin("home", { pets: ["alice"], writePolicy: "approval" }, "session");
    const client = clients.at(-1)!;
    client.events.qr("2@qr"); client.events.open(ME); client.events.status("online");
    const result = await whatsapp.poll("home", p.id, "session");
    if (result.status !== "connected") throw new Error("not connected");
    return result.connection;
  };
  /** The saved connection's linked device comes online (after a restart it is still connecting until it does). */
  const online = () => clients.at(-1)!.events.status("online");
  const decide = (id: string) => service.decide(id, "approve", { via: "admin", fingerprint: store.approvals.get(id)!.fingerprint });
  const pending = async () => { await waitFor(() => store.approvals.list().some((record) => record.state === "pending")); return store.approvals.list().find((record) => record.state === "pending")!; };
  const settled = async (id: string) => { await waitFor(() => !["pending", "executing"].includes(store.approvals.get(id)!.state)); return store.approvals.get(id)!; };
  /** The WhatsApp connections as kept, changed in place (as a second writer would). */
  const edit = (change: (c: Record<string, unknown>) => void) => {
    const items = JSON.parse(store.get("house.connectors.whatsapp.v1")!) as Record<string, unknown>[];
    items.forEach(change);
    store.set("house.connectors.whatsapp.v1", JSON.stringify(items));
  };
  const stop = () => { service.stop(); writes.stop(); whatsapp.stop(); };
  return {
    dir, store, blobs, service, writes, whatsapp, sent, lookups, outbox, claim, connect, online, decide, pending, settled, edit, stop,
    behavior: (f: Behavior) => { behavior = f; }, lookup: (f: typeof lookup) => { lookup = f; }, close: () => { stop(); store.close(); blobs.close(); },
  };
}

test("restart: a WhatsApp reply waiting stays waiting; decided while Household starts it is refused; on a fresh card where the first was, one press sends it once, quoting the message as it was when asked", async () => {
  const dir = tempDir();
  const first = run(dir, { ask: async (_caller, _write, _signal, _at, hooks) => { hooks?.posted({ channel: "telegram:x", place: "place-1", ref: "card-1", split: false, format: "html", headline: "Send" }); return new Promise(() => {}); } });
  first.claim();
  const id = await first.connect();
  first.store.whatsapp.upsertContact(id, { jid: MUM, name: "Мама" });
  first.store.whatsapp.addMessages(id, [{ chat: MUM, id: "m1", fromMe: false, sender: MUM, at: 100, kind: "text", text: "Купи молоко" }]);
  const call = first.whatsapp.request(caller, id, "messages.send", { to: "+34 611 222 333", text: "Куплю", replyTo: "m1" }, undefined, "r-1");
  const asked = await first.pending();
  expect(asked).toMatchObject({ durable: true, accountId: ME.jid, provider: "connector:whatsapp", operation: "messages.send", operationVersion: 1, data: { label: "WhatsApp" } });
  expect(JSON.parse(asked.basis!).content).toEqual({ to: "+34 611 222 333", text: "Куплю", replyTo: { id: "m1", fromMe: false, sender: MUM, text: "Купи молоко" }, name: "Мама", address: "+34611222333" });
  expect(first.sent).toEqual([]);
  first.stop();
  expect(await within(call)).toMatchObject({ message: `Household is stopping; your request is still waiting for approval (${asked.id}).` });
  first.store.close(); first.blobs.close();

  const fresh: { place: string; write: ConnectorWriteView; hooks: ApprovalCardHooks }[] = [];
  const second = run(dir, {
    ask: () => new Promise(() => {}),
    askAgain: async (_caller, write, place, _signal, hooks) => { fresh.push({ place: place.place, write, hooks }); hooks.posted({ channel: "telegram:x", place: place.place, ref: "card-2", split: false, format: "html", headline: "Send" }); return new Promise(() => {}); },
  });
  second.online();
  // The quoted message edited since: what goes is what was shown.
  second.store.whatsapp.editMessage(id, MUM, "m1", { text: "Купи кефир", at: 200 }, { fromMe: false, sender: MUM });
  expect(second.claim().kept).toEqual([asked.id]);
  expect(await second.decide(asked.id)).toMatchObject({ refused: "starting" });
  expect(second.service.adopt(() => undefined)).toEqual([asked.id]);
  await second.writes.repost([asked.id]);
  expect(fresh.map((each) => each.place)).toEqual(["place-1"]);
  expect(fresh[0]!.write.preview).toEqual(JSON.parse(asked.basis!).preview);
  expect(fresh[0]!.write.preview).toMatchObject({ kind: "message", to: "Мама", address: "+34611222333", text: "Куплю", facts: [{ label: "In reply to", value: "Купи молоко", quote: true }] });
  expect(await fresh[0]!.hooks.decide("approved", { channel: "telegram:x", person: "42" })).toEqual({ taken: "approved" });
  const record = await second.settled(asked.id);
  expect(record).toMatchObject({ state: "done", result: { data: { sent: true, chat: MUM } } });
  const wire = WHATSAPP_APPROVAL_OPERATIONS[0]!.request(WHATSAPP_APPROVAL_OPERATIONS[0]!.content.parse(JSON.parse(record.basis!).content), asked.id, []) as Extract<WhatsAppWire, { call: "sendText" }>;
  expect(second.sent).toEqual([{ call: "sendText", chat: MUM, text: wire.text, quoted: { chat: MUM, ...wire.quoted } }]);
  expect(second.lookups).toEqual(["34611222333"]);
  // Never again.
  expect(await second.decide(asked.id)).toMatchObject({ refused: "not-waiting" });
  expect(await within(second.whatsapp.request(caller, id, "messages.send", { to: "+34 611 222 333", text: "Куплю", replyTo: "m1" }, undefined, "r-1"))).toMatchObject({ trust: "external" });
  expect(second.sent).toHaveLength(1);
  second.close();
}, 15_000);

test("restart: approved while its linked device is still connecting, a WhatsApp send sends nothing (failed); a number WhatsApp can't look up fails the same way", async () => {
  for (const scene of ["connecting", "lookup"] as const) {
    const dir = tempDir();
    const first = run(dir);
    first.claim();
    const id = await first.connect();
    void first.whatsapp.request(caller, id, "messages.send", { to: "+34 611 222 333", text: "Hi" }, undefined, "r-1").catch(() => {});
    const asked = await first.pending();
    first.stop(); first.store.close(); first.blobs.close();
    const second = run(dir);
    if (scene === "lookup") { second.online(); second.lookup(async () => { throw new Error("usync timeout"); }); }
    second.claim();
    second.service.adopt(() => undefined);
    expect(await second.decide(asked.id)).toEqual({ taken: "approved" });
    const record = await second.settled(asked.id);
    expect({ scene, state: record.state, detail: record.detail }).toEqual({ scene, state: "failed", detail: scene === "connecting" ? "WhatsApp is not connected right now; retry in a minute. Nothing was sent." : "Could not check this number with WhatsApp; retry shortly. Nothing was sent." });
    expect(second.sent).toEqual([]);
    second.close();
  }
}, 15_000);

test("approved WhatsApp changes end as they did: the device refusing to send because it is not connected failed; a send WhatsApp does not confirm, or one cut off by a stop, may have been sent (unknown); none is sent again", async () => {
  const scenes: { scene: string; behavior: Behavior; state: "failed" | "unknown" }[] = [
    { scene: "not connected", behavior: async () => { throw new WhatsAppNotConnected("WhatsApp is still connecting; try again in a moment"); }, state: "failed" },
    { scene: "no ack", behavior: async () => undefined, state: "unknown" },
    { scene: "socket error", behavior: async () => { throw new Error("Connection Closed"); }, state: "unknown" },
    { scene: "stopped while sending", behavior: () => new Promise(() => {}), state: "unknown" },
  ];
  for (const { scene, behavior, state } of scenes) {
    const s = run(tempDir());
    const id = await s.connect();
    void s.whatsapp.request(caller, id, "files.send", { to: "123-456@g.us", path: "outbox/plan.pdf", caption: "План" }, undefined, "f-1").catch(() => {});
    const asked = await s.pending();
    s.behavior(behavior);
    expect(await s.decide(asked.id)).toEqual({ taken: "approved" });
    if (scene === "stopped while sending") { await waitFor(() => s.sent.length === 1); s.whatsapp.stop(); }
    const record = await s.settled(asked.id);
    expect({ scene, state: record.state }).toEqual({ scene, state });
    expect(record.detail).toBe(state === "failed" ? "WhatsApp is not connected right now, so nothing was sent. Nothing was done." : "WhatsApp did not confirm it, so it may have been sent: read the chat before sending again. It will not be sent again.");
    expect(s.sent).toEqual([{ call: "sendFile", chat: "123-456@g.us", file: { name: "plan.pdf", mimetype: "application/pdf", bytes: [1, 2, 3] }, caption: "План" }]);
    expect(await s.decide(asked.id)).toMatchObject({ refused: "not-waiting" });
    s.close();
  }
});

test("a WhatsApp file goes from its blob as approved: the file changed in the outbox meanwhile changes nothing; a tampered basis or blob sends nothing (cancelled)", async () => {
  for (const scene of ["outbox changed", "basis", "blob"] as const) {
    const s = run(tempDir());
    const id = await s.connect();
    const call = s.whatsapp.request(caller, id, "files.send", { to: "123-456@g.us", path: "outbox/plan.pdf" }, undefined, `f-${scene.length}`);
    const asked = await s.pending();
    s.outbox.set("outbox/plan.pdf", new Uint8Array([7, 7]));
    if (scene !== "outbox changed") {
      const db = new Database(join(s.dir, scene === "basis" ? "household.db" : "approval-blobs.db"));
      if (scene === "basis") db.run("UPDATE approvals SET basis = replace(basis, '123-456@g.us', '999-999@g.us') WHERE id = ?", [asked.id]);
      else db.run("UPDATE blobs SET bytes = ? WHERE approval = ?", [new Uint8Array([6, 6, 6]), asked.id]);
      db.close();
      expect(await s.service.decide(asked.id, "approve", { via: "admin", fingerprint: asked.fingerprint })).toEqual({ ended: "cancelled", detail: NOT_WHAT_WAS_SHOWN });
      expect(await within(call)).toBeInstanceOf(Error);
      expect(s.sent).toEqual([]);
    } else {
      expect(await s.decide(asked.id)).toEqual({ taken: "approved" });
      expect(await within(call)).toMatchObject({ data: { sent: true } });
      expect(s.sent.map((each) => each.file!.bytes)).toEqual([[1, 2, 3]]);
    }
    s.close();
  }
});

test("approved, a WhatsApp change goes only through the account the owner approved for: the connection paired with another account since cancels it, nothing sent", async () => {
  const s = run(tempDir());
  const id = await s.connect();
  const call = s.whatsapp.request(caller, id, "messages.react", { chat: MUM, messageId: "m1", emoji: "👍" }, undefined, "acct");
  const asked = await s.pending();
  s.edit((c) => Object.assign(c, { jid: "34699999999@s.whatsapp.net" }));
  expect(await s.decide(asked.id)).toMatchObject({ ended: "cancelled", detail: expect.stringContaining("paired with another account") });
  expect(await within(call)).toBeInstanceOf(Error);
  expect(s.sent).toEqual([]);
  s.close();
});

test("the secret scan: no WhatsApp session key is kept in any row, key or blob of a WhatsApp change, waiting or ended", async () => {
  const s = run(tempDir(), { ask: () => new Promise(() => {}) });
  const id = await s.connect();
  // The linked device's keys, as Baileys keeps them in Household's database.
  const auth = (JSON.parse(s.store.get("house.connectors.whatsapp.v1")!) as { auth: string }[])[0]!.auth;
  s.store.whatsapp.authSet(auth, [["creds", JSON.stringify({ noiseKey: { private: "private-noise-key" }, signedIdentityKey: { private: "private-identity-key" }, advSecretKey: "private-adv-secret" })], ["session-1", "private-session-key"]]);
  const secrets = ["private-noise-key", "private-identity-key", "private-adv-secret", "private-session-key"];
  expect(s.whatsapp.secretValues()).toEqual([]);
  s.store.whatsapp.addMessages(id, [{ chat: MUM, id: "m1", fromMe: false, sender: MUM, at: 100, kind: "text", text: "Купи молоко" }]);
  const calls = [
    s.whatsapp.request(caller, id, "messages.send", { to: MUM, text: "Hi", replyTo: "m1" }, undefined, "s1"),
    s.whatsapp.request(caller, id, "files.send", { to: MUM, path: "outbox/plan.pdf" }, undefined, "s2"),
    s.whatsapp.request(caller, id, "messages.react", { chat: MUM, messageId: "m1", emoji: "👍" }, undefined, "s3"),
  ];
  for (const call of calls) void call.catch(() => {});
  await waitFor(() => s.store.approvals.list().filter((record) => record.state === "pending").length === 3);
  /** Every column of every row of the approvals, their keys, and every blob (its bytes as text too), raw. */
  const raw = () => {
    const main = new Database(join(s.dir, "household.db"), { readonly: true }), files = new Database(join(s.dir, "approval-blobs.db"), { readonly: true });
    try {
      const rows = [...main.query("SELECT * FROM approvals").all(), ...main.query("SELECT * FROM approval_keys").all()];
      const blobs = files.query<Record<string, unknown> & { bytes: Uint8Array }, []>("SELECT * FROM blobs").all();
      return { count: blobs.length, text: JSON.stringify(rows) + JSON.stringify(blobs.map(({ bytes, ...rest }) => rest)) + blobs.map(({ bytes }) => Buffer.from(bytes).toString("latin1")).join("") };
    } finally { main.close(); files.close(); }
  };
  const waiting = raw();
  // The file is a blob: scanned too.
  expect(waiting.count).toBe(1);
  for (const secret of [...secrets, auth]) expect(waiting.text).not.toContain(secret);
  // Ended: the file sent, the others withdrawn by their bot.
  const file = s.store.approvals.list().find((record) => record.operation === "files.send")!;
  expect(await s.decide(file.id)).toEqual({ taken: "approved" });
  await s.settled(file.id);
  for (const record of s.store.approvals.list().filter((each) => each.state === "pending")) s.writes.cancel(caller, record.id, () => true);
  await Promise.allSettled(calls);
  for (const secret of [...secrets, auth]) expect(raw().text).not.toContain(secret);
  s.close();
});
