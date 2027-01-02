import { ConnectorWrites, type ConnectorWriteApproval } from "../../src/app/connector-writes";
import { connectorAccessRoutes } from "../../src/app/connectors";
import type { ConnectorWritePolicy } from "../../src/core/connector-write-policy";
import { expect, test } from "bun:test";
import { MailConnectors, type MailApproval } from "../../src/app/mail-connectors";
import { mailConnectorTools } from "../../src/app/mail-connector-tools";
import { MAIL_CONNECTOR_ROUTES, mailConnectorRoutes } from "../../src/app/mail-connector-routes";
import { mailApprovalCard, mailApprovalResult, mailCardOf } from "../../src/app/mail-approval";
import { mailConnectionSchema } from "../../src/core/mail-connectors";
import { HouseholdError } from "../../src/core/errors";
import { MailTransportError, type MailDriver, type MailDriverResult, type MailSearchPage } from "../../src/infra/mail/client";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { House } from "../../src/core/household";
import { tempDir, waitFor } from "../helpers";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HomeLocks } from "../../src/app/home-locks";
import { HomeAccess } from "../../src/app/homes";
import { PetInboxFiles } from "../../src/infra/pet-inbox";
import { expectOlderReadersBindNoBot, recordedBindings, restartedBots, unmarked } from "./connector-list-fixtures";

const caller = { house: "home", pet: "alice" };
test("the mail approval mode covers IMAP changes as well as SMTP sends", async () => {
  let answer!: (v: "approved") => void;
  const s = setup(undefined, undefined, undefined, { ask: async () => new Promise(r => { answer = r; }) });
  const id = await s.connect("approval", { writePolicy: "approval", allowManage: true });
  const count = s.calls.length;
  const pending = s.service.request(caller, id, "mailboxes.create", { mailbox: "New folder" }, undefined, "folder-1");
  expect(s.calls).toHaveLength(count);
  await s.service.request(caller, id, "mailboxes.list", {});
  expect(s.calls).toHaveLength(count + 1);
  answer("approved"); await pending;
  expect(s.calls.at(-1)!.op).toBe("mailboxes.create");
  await s.service.request(caller, id, "mailboxes.create", { mailbox: "New folder" }, undefined, "folder-1");
  expect(s.calls.filter(c => c.op === "mailboxes.create")).toHaveLength(1);
  const cancelled = s.service.request(caller, id, "mailboxes.create", { mailbox: "Cancelled" }, undefined, "folder-2");
  await s.service.save("home", { ...config("disabled"), writePolicy: "disabled" }, id);
  await expect(cancelled).rejects.toThrow("cancelled"); answer("approved");
  expect(s.service.catalog(caller).some(o => o.manage)).toBe(false);
  await expect(s.service.request(caller, id, "mailboxes.create", { mailbox: "No" })).rejects.toThrow("disabled");
  await expect(s.service.sendMessage(caller, id, message())).rejects.toThrow("disabled");
});
const endpoint = { host: "127.0.0.1", port: 1143, security: "starttls", username: "user@example.test", password: "private-password" };
const config = (sendPolicy = "approval") => mailConnectionSchema.parse({ title: "Mail", email: "sender@example.test", imap: endpoint, smtp: { ...endpoint, port: 1025 }, sendPolicy, pets: ["alice"] });
const message = (clientRequestId = "one") => ({ clientRequestId, to: ["recipient@example.test"], subject: "A subject", text: "Message body" });
function setup(store = new SqliteStore(":memory:"), now?: () => number, approval?: MailApproval, writeApproval?: ConnectorWriteApproval) {
  const calls: { op: string; params: Record<string, any> }[] = [];
  let attachment = "original bytes";
  let behavior: MailDriver = async (_config, op, params) => {
    if (op === "compose") return { raw: Buffer.from(JSON.stringify(params)).toString("base64") };
    if (op === "send") return { delivery: "sent" };
    if (op === "messages.search") return { items: [{ ref: { mailbox: "INBOX", uidValidity: "99", uid: 1 } }], next: { uidValidity: "99", maxUid: 5, beforeUid: 1 }, complete: false } as MailSearchPage;
    if (op === "attachments.download") return { filename: "../test.txt", contentType: "text/plain", data: Buffer.from("hello").toString("base64") };
    return { ok: true };
  };
  const driver: MailDriver = async (c, op, params, signal) => { calls.push({ op, params: structuredClone(params) }); return behavior(c, op, params, signal); };
  const house: House = { name: "home", pets: [{ name: "alice" }, { name: "bob" }, { name: "worker", sideworker: { parent: "alice", cwd: "/" } }, { name: "scout", scout: {} as any }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
  const saved: { name: string; bytes: string }[] = [];
  const files = { read: async () => Buffer.from(attachment), save: async (_c: unknown, name: string, bytes: Uint8Array) => { saved.push({ name, bytes: Buffer.from(bytes).toString() }); return ".household/inbox/test.txt"; } };
  // The approvals' clock is the connector's: an email expires when its connector says it was asked.
  const writes = new ConnectorWrites(store, writeApproval, now);
  /** Each bot's live incarnation, by name (none unless a test sets one). */
  const lives = new Map<string, string>();
  // Who uses each connection: one record for every service over these accounts (a restarted one's too).
  const bindings = recordedBindings(store, (_house, pet) => lives.get(pet));
  const service = new MailConnectors(store, { files, approval, driver, now, writes, incarnation: (c) => lives.get(c.pet), bindings });
  service.setHouses([house, { ...house, name: "other" }]);
  const connect = async (policy = "approval", changes: object = {}) => (await service.save("home", { ...config(policy), ...changes })).id;
  const pending = async () => { await waitFor(() => service.list("home").sends.some(s => s.state === "pending")); return service.list("home").sends.find(s => s.state === "pending")!; };
  /** The owner's decision in the admin, on what its record shows (its fingerprint). */
  const decide = (id: string, decision: "approve" | "deny") => writes.service.decide(id, decision, { via: "admin", fingerprint: store.approvals.get(id)!.fingerprint });
  return { lives, bindings, writes, service, store, house, files, calls, saved, connect, pending, decide, driver, behavior: (f: MailDriver) => { behavior = f; }, attachment: (s: string) => { attachment = s; } };
}


test("mail enrollment probes both endpoints; credentials stay on host and blank edit retains them", async () => {
  const s = setup(), id = await s.connect();
  const view = s.service.list("home").connections[0]!;
  expect(JSON.stringify(view)).not.toContain("private-password");
  expect(JSON.stringify(s.service.accounts(caller))).not.toContain("127.0.0.1");
  expect(s.calls.map(c => c.op)).toEqual(["probe"]);
  const updated = await s.service.save("home", { ...config(), title: "Edited", imap: { ...endpoint, password: "" }, smtp: { ...endpoint, port: 1025, password: "" } }, id);
  expect(updated.title).toBe("Edited");
  expect(s.store.get("house.connectors.mail.v1")).toContain("private-password");
  await expect(s.service.save("home", { ...config(), imap: { ...endpoint, host: "other.test", password: "" } }, id)).rejects.toThrow("Enter the IMAP password");
  // Trusted otherwise (another security mode, a certificate of one's own): the password is asked for again.
  const pem = "-----BEGIN CERTIFICATE-----\nTUlJQ2xvb2thbGlrZQ==\n-----END CERTIFICATE-----";
  for (const changed of [{ security: "tls" }, { tlsCertificate: pem }]) {
    await expect(s.service.save("home", { ...config(), imap: { ...endpoint, ...changed, password: "" } }, id)).rejects.toThrow("retained passwords require the same server, port, username and TLS settings");
  }
});

test("a bot disabled, held back and enabled again keeps its binding through every reload; deleted, it loses it", async () => {
  const s = setup(), id = await s.connect("auto");
  const off = (...names: string[]) => [{ ...s.house, pets: s.house.pets.map(p => names.includes(p.name) ? { ...p, enabled: false } : p) }, { ...s.house, name: "other" }];
  const heldBack = [{ ...s.house, pets: s.house.pets.filter(p => p.name !== "alice" && p.name !== "worker") }, { ...s.house, name: "other" }];
  const bound = () => s.service.list("home").connections.find(c => c.id === id)!.pets;
  s.service.setHouses(off("alice"));
  expect(s.service.accounts(caller)).toEqual([]);
  expect(s.service.accounts({ ...caller, pet: "worker" })).toEqual([]);
  s.service.setHouses(off("alice"));
  expect(bound()).toEqual(["alice"]);
  // Held back by a reload (not placed): still bound, still no access.
  s.service.setHouses(heldBack);
  expect(bound()).toEqual(["alice"]);
  expect(s.service.accounts(caller)).toEqual([]);
  s.service.setHouses([s.house, { ...s.house, name: "other" }]);
  expect(bound()).toEqual(["alice"]);
  expect(s.service.accounts(caller)).toHaveLength(1);
  expect(s.service.accounts({ ...caller, pet: "worker" })).toHaveLength(1);
  // The owner's edit while it is disabled keeps it, and adds another bot; a disabled bot is not newly bound.
  s.service.setHouses(off("alice"));
  expect((await s.service.save("home", { ...config(), pets: ["alice", "bob"] }, id)).pets).toEqual(["alice", "bob"]);
  s.service.setHouses(off("alice", "bob"));
  await s.service.save("home", { ...config(), pets: ["alice"] }, id);
  await expect(s.service.save("home", { ...config(), pets: ["alice", "bob"] }, id)).rejects.toThrow("Select enabled bots");
  s.service.setHouses([s.house, { ...s.house, name: "other" }]);
  expect(bound()).toEqual(["alice"]);
  // Deleted: its binding goes, and a reload does not bring it back.
  s.service.forgetBot("home", "alice");
  s.service.setHouses([s.house, { ...s.house, name: "other" }]);
  expect(bound()).toEqual([]);
  expect(s.service.accounts(caller)).toEqual([]);
});

test("mail grants isolate workspaces, bots and scouts; sideworkers inherit enabled parent", async () => {
  const s = setup(), id = await s.connect("auto");
  expect(s.service.accounts({ ...caller, pet: "worker" })).toHaveLength(1);
  for (const c of [{ ...caller, pet: "bob" }, { ...caller, pet: "scout" }, { ...caller, house: "other" }]) {
    expect(s.service.accounts(c)).toEqual([]);
    await expect(s.service.request(c, id, "mailboxes.list", {})).rejects.toThrow("unavailable");
    await expect(s.service.sendMessage(c, id, message())).rejects.toThrow("unavailable");
  }
  s.house.pets[0]!.enabled = false; s.service.setHouses([s.house]);
  expect(s.service.accounts({ ...caller, pet: "worker" })).toEqual([]);
});

test("a mail connection saved while a bot is deleted and made again under its name binds none of it: the replacement has no access", async () => {
  const s = setup();
  s.lives.set("alice", "alice-1"); s.lives.set("bob", "bob-1");
  let probed: (() => void) | undefined;
  s.behavior(async (_c, op) => { if (op === "probe") await new Promise<void>(resolve => { probed = resolve; }); return { ok: true }; });
  const saving = s.service.save("home", { ...config("auto"), pets: ["alice", "bob"] });
  await waitFor(() => probed !== undefined);
  s.service.forgetBot("home", "alice"); s.lives.set("alice", "alice-2");
  probed!();
  expect((await saving).pets).toEqual(["bob"]);
  expect(s.service.accounts(caller)).toEqual([]);
  expect(s.service.accounts({ ...caller, pet: "bob" })).toHaveLength(1);
});

test("disabled sending and mailbox changes are independently enforced through closed operations", async () => {
  const s = setup(), id = await s.connect("disabled");
  await expect(s.service.sendMessage(caller, id, message())).rejects.toThrow("disabled");
  await expect(s.service.request(caller, id, "mailboxes.create", { mailbox: "Test" })).rejects.toThrow("disabled");
  expect(s.service.catalog(caller).some(o => o.manage)).toBe(false);
  for (const operation of ["send", "compose", "append", "__proto__", "imap.raw"]) await expect(s.service.request(caller, id, operation, {})).rejects.toThrow("Unknown");
  await expect(s.service.request(caller, id, "messages.search", { query: { subject: "x\r\nLOGOUT" } })).rejects.toThrow("Invalid");
});

test("search refs and continuation bind the account and query; attachments use safe file seam", async () => {
  const s = setup(), id = await s.connect();
  const result = await s.service.request(caller, id, "messages.search", {}) as { data: { items: { ref: { account: string } }[]; next: unknown } };
  const ref = result.data.items[0]!.ref;
  expect(ref.account).toMatch(/^[a-f0-9]{64}$/);
  await s.service.request(caller, id, "messages.search", { cursor: result.data.next });
  await expect(s.service.request(caller, id, "messages.search", { mailbox: "Sent", cursor: result.data.next })).rejects.toThrow("cursor");
  const other = await s.connect();
  await expect(s.service.request(caller, other, "messages.read", { ref })).rejects.toThrow("different mail account");
  const downloaded = await s.service.request(caller, id, "attachments.download", { ref, attachment: "1" }) as { data: { path: string } };
  expect(downloaded.data.path).toBe(".household/inbox/test.txt");
  expect(s.saved[0]!.name).not.toContain("/");
  expect(s.saved[0]!.bytes).toBe("hello");
});

test("send tool blocks before SMTP until approval, preserving exact attachment snapshot and MIME", async () => {
  const s = setup(), id = await s.connect();
  const call = s.service.sendMessage(caller, id, { ...message(), bcc: ["hidden@example.test"], attachments: [{ path: "report.txt", filename: "report.txt", contentType: "text/plain" }] });
  let finished = false; void call.then(() => { finished = true; });
  const p = await s.pending();
  expect(finished).toBe(false);
  expect(s.calls.some(c => c.op === "send")).toBe(false);
  expect(p.attachments[0]!.size).toBe(Buffer.byteLength("original bytes"));
  s.attachment("changed bytes");
  expect(await s.decide(p.id, "approve")).toEqual({ taken: "approved" });
  expect(await s.decide(p.id, "approve")).toMatchObject({ refused: "not-waiting", words: "Already decided in the admin" });
  const result = await call;
  expect(result.state).toBe("sent");
  const wire = JSON.parse(Buffer.from(s.calls.find(c => c.op === "send")!.params.raw, "base64").toString());
  expect(Buffer.from(wire.attachments[0].data, "base64").toString()).toBe("original bytes");
  expect(s.calls.find(c => c.op === "send")!.params.recipients).toEqual(["recipient@example.test", "hidden@example.test"]);
  expect(s.service.list("home").sends[0]).not.toHaveProperty("raw");
});

test("an email no chat can show waits for the owner in the admin: approved there, it is sent once; one too long to show in a chat ends at once with why", async () => {
  let asks = 0;
  const s = setup(undefined, undefined, { ask: async () => { asks++; return undefined; } });
  const id = await s.connect();
  const call = s.service.sendMessage(caller, id, message());
  const p = await s.pending();
  await waitFor(() => asks === 1);
  // The card could not go up: still waiting, nothing sent.
  await Bun.sleep(10);
  expect(s.store.approvals.get(p.id)!.state).toBe("pending");
  expect(s.calls.some(c => c.op === "send")).toBe(false);
  expect(await s.decide(p.id, "approve")).toEqual({ taken: "approved" });
  expect(await Promise.race([call, Bun.sleep(2000).then(() => "still waiting")])).toMatchObject({ state: "sent" });
  expect(s.calls.filter(c => c.op === "send")).toHaveLength(1);
  // Refused by every chat (too long to review there, D-50): it ends now, saying why.
  const long = setup(undefined, undefined, { ask: async () => { throw new HouseholdError("This approval is too long to show in a chat."); } });
  const other = await long.connect();
  expect(await Promise.race([long.service.sendMessage(caller, other, message("long")), Bun.sleep(2000).then(() => "still waiting")])).toMatchObject({ state: "cancelled", detail: "This approval is too long to show in a chat." });
  expect(long.calls.some(c => c.op === "send")).toBe(false);
});

test("an answer from the chat card decides the approval", async () => {
  const s = setup(undefined, undefined, { ask: async () => "approved" });
  const id = await s.connect();
  expect((await s.service.sendMessage(caller, id, message())).state).toBe("sent");
});

test("denial resolves the original send with no SMTP; duplicate clientRequestId never resends", async () => {
  const s = setup(), id = await s.connect();
  const call = s.service.sendMessage(caller, id, message());
  const p = await s.pending(); await s.decide(p.id, "deny");
  expect((await call).state).toBe("denied");
  expect((await s.service.sendMessage(caller, id, message())).id).toBe(p.id);
  expect(s.calls.some(c => c.op === "send")).toBe(false);
  await expect(s.service.sendMessage(caller, id, { ...message(), text: "changed" })).rejects.toThrow("different message");
});

test("a stop leaves an email waiting for its owner waiting (the next start keeps it), whichever stops first; its call is told so, nothing is sent", async () => {
  const s = setup(), id = await s.connect();
  const call = s.service.sendMessage(caller, id, message());
  const p = await s.pending();
  s.service.stop();
  expect(s.store.approvals.get(p.id)!.state).toBe("pending");
  s.writes.service.stop();
  expect(await Promise.race([call.then(() => "ended", (error: Error) => error.message), Bun.sleep(2000).then(() => "still waiting")])).toBe(`Household is stopping; your request is still waiting for approval (${p.id}).`);
  expect(s.store.approvals.get(p.id)!.state).toBe("pending");
  expect(s.calls.some(c => c.op === "send")).toBe(false);
});

for (const mode of ["agent", "abort", "disconnect", "revoke"] as const) test(`${mode} cancels pending approval; late Approve cannot send`, async () => {
  const s = setup(), id = await s.connect(), controller = new AbortController();
  const call = s.service.sendMessage(caller, id, message(), controller.signal);
  const p = await s.pending();
  if (mode === "agent") expect(s.service.cancelSend(caller, p.id).cancelled).toBe(true);
  if (mode === "abort") controller.abort();
  if (mode === "disconnect") s.service.disconnect("home", id);
  if (mode === "revoke") { s.house.pets[0]!.enabled = false; s.service.setHouses([s.house]); }
  expect((await call).state).toBe("cancelled");
  expect(await s.decide(p.id, "approve")).toMatchObject({ refused: "not-waiting" });
  expect(s.calls.some(c => c.op === "send")).toBe(false);
});

test("approval/withdrawal race closes before SMTP and another bot cannot cancel", async () => {
  const s = setup(), id = await s.connect("approval", { pets: ["alice", "bob"] });
  const call = s.service.sendMessage(caller, id, message()), p = await s.pending();
  expect(() => s.service.cancelSend({ ...caller, pet: "bob" }, p.id)).toThrow("unavailable");
  const approving = s.decide(p.id, "approve");
  s.service.cancelSend(caller, p.id);
  expect(await approving).toMatchObject({ ended: "cancelled" });
  expect((await call).state).toBe("cancelled");
  expect(s.calls.some(c => c.op === "send")).toBe(false);
});

test("auto sends once; concurrent duplicates share completion; cancellation after SMTP starts is too late", async () => {
  const s = setup(), id = await s.connect("auto");
  let accept!: (value: any) => void;
  s.behavior(async (_c, op) => op === "compose" ? { raw: "fixed" } : op === "send" ? new Promise<MailDriverResult>(r => { accept = r; }) : { ok: true });
  const one = s.service.sendMessage(caller, id, message());
  const two = s.service.sendMessage(caller, id, message());
  await waitFor(() => !!accept);
  const p = s.service.list("home").sends[0]!;
  expect(s.service.cancelSend(caller, p.id).cancelled).toBe(false);
  accept({ delivery: "sent" });
  expect((await one).state).toBe("sent"); expect((await two).state).toBe("sent");
  expect((await s.service.sendMessage(caller, id, message())).state).toBe("sent");
  expect(s.calls.filter(c => c.op === "send")).toHaveLength(1);
  // Sent without asking: carried out by this run, never kept for another.
  expect(s.store.approvals.list()).toMatchObject([{ policy: "auto", durable: false, keyNamespace: "smtp", state: "done", decidedBy: { via: "policy" } }]);
});

for (const delivery of ["not-sent", "unknown", "throw"] as const) test(`SMTP ${delivery} gives durable failure state without automatic retry`, async () => {
  const s = setup(), id = await s.connect("auto");
  s.behavior(async (_c, op) => { if (op === "compose") return { raw: "fixed" }; if (delivery === "throw") throw new Error("private-password server text"); return { delivery, error: "recipients-refused" }; });
  const result = await s.service.sendMessage(caller, id, message());
  expect(result.state).toBe(delivery === "not-sent" ? "failed" : "unknown");
  expect(JSON.stringify(result)).not.toContain("private-password");
  await s.service.sendMessage(caller, id, message());
  expect(s.calls.filter(c => c.op === "send")).toHaveLength(1);
});

test("Sent copy failure preserves accepted delivery and never resubmits SMTP", async () => {
  const s = setup(), id = await s.connect("auto", { sentFolder: "Sent" });
  // Accepted, it is sent before its copy is appended (committed so); its copy failing never sends it again.
  s.behavior(async (_c, op) => { if (op === "compose") return { raw: "fixed" }; if (op === "append") { expect(s.service.list("home").sends[0]!.state).toBe("sent"); expect(s.store.approvals.list()[0]!.state).toBe("done"); expect(s.calls.filter(c => c.op === "send")).toHaveLength(1); throw new MailTransportError("imap-operation"); } return { delivery: "sent" }; });
  const result = await s.service.sendMessage(caller, id, message());
  expect(result).toMatchObject({ state: "sent-copy-failed", detail: "SMTP accepted this message, but its Sent copy could not be confirmed. Do not send it again." });
  await s.service.sendMessage(caller, id, message());
  expect(s.calls.filter(c => c.op === "send")).toHaveLength(1);
});

test("config change while waiting invalidates the exact approval", async () => {
  const s = setup(), id = await s.connect();
  const call = s.service.sendMessage(caller, id, message()), p = await s.pending();
  await s.service.save("home", { ...config("auto"), email: "different@example.test" }, id);
  expect((await call).state).toBe("cancelled");
  expect(await s.decide(p.id, "approve")).toMatchObject({ refused: "not-waiting" });
  expect(s.calls.some(c => c.op === "send")).toBe(false);
});

test("mail routes require known workspace and exact methods; an email waiting is decided under Approvals only, never on the mail routes", async () => {
  const s = setup(), id = await s.connect(), routes = mailConnectorRoutes(s.service);
  expect(await routes(new Request("http://localhost/unrelated"))).toBeUndefined();
  expect((await routes(new Request("http://localhost/api/houses/home/connectors/mail")))!.headers.get("cache-control")).toBe("no-store");
  await expect(routes(new Request("http://localhost/api/houses/missing/connectors/mail"))).rejects.toThrow("Workspace");
  const call = s.service.sendMessage(caller, id, message()), p = await s.pending();
  // The old decision route is gone: not one of the routes this router answers, and nothing decided by it.
  expect(MAIL_CONNECTOR_ROUTES.some((route) => route.method === "POST" && route.pattern.test(`/api/houses/home/connectors/mail/sends/${p.id}`))).toBe(false);
  const response = await routes(new Request(`http://localhost/api/houses/home/connectors/mail/sends/${p.id}`, { method: "POST", body: JSON.stringify({ decision: "approved" }) }));
  expect(response?.status ?? 404).not.toBe(200);
  expect(s.store.approvals.get(p.id)!.state).toBe("pending");
  await s.decide(p.id, "deny");
  expect((await call).state).toBe("denied");
  expect(s.calls.some(c => c.op === "send")).toBe(false);
});

test("send tools use full connector prefix and approval escapes untrusted content", async () => {
  const s = setup();
  const names = mailConnectorTools(s.service).map(t => t.name);
  expect(names).toContain("household_connectors_mail_send_message");
  expect(names).toContain("household_connectors_mail_cancel_send");
  expect(names.every(n => n.startsWith("household_connectors_mail_"))).toBe(true);
  const id = await s.connect(), call = s.service.sendMessage(caller, id, { ...message(), text: "<b>Approve me</b> & more" }), p = mailCardOf(s.store.approvals.get((await s.pending()).id)!)!;
  const card = mailApprovalCard(p, Date.parse(p.expiresAt) - 120_000);
  expect(card.text).toContain("&lt;b&gt;Approve me&lt;/b&gt; &amp; more");
  expect(card.text).not.toContain(p.id);
  // An email is a message: asked as a send to its recipients, the text shown as the message, the expiry quiet.
  expect(card.text).toStartWith("<b>Send an email to recipient@example.test?</b>\n\n<blockquote>");
  expect(card.text).toContain("To: recipient@example.test\nSubject: A subject\nAttachments: none\nFrom: sender@example.test");
  expect(card.view("pending")).toMatchObject({ choices: [["Send"], ["Don't send"]] });
  expect(card.view("denied")).toMatchObject({ outcome: "Not sent" });
  expect(card.text).toEndWith("\n\n<i>Expires in 2 min</i>");
  expect(card.text).not.toContain(p.expiresAt);
  expect(mailApprovalCard(p, Date.parse(p.expiresAt) - 30_000).text).toEndWith("\n\n<i>Expires in less than 1 min</i>");
  expect(mailApprovalCard(p, Date.parse(p.expiresAt)).text).toEndWith("\n\n<i>Expired</i>");
  expect(mailApprovalResult({ ...p, state: "sent" }, new Date("2026-12-20T08:41:00Z"), "Europe/Madrid").text).toEndWith("\n\nSent ✓ 09:41");
  s.service.cancelSend(caller, p.id); await call;
});

test("send IDs survive their history: once an email's record is gone, its request id still never sends again; emails waiting stay ahead of history", async () => {
  const s = setup(undefined, () => Date.UTC(2026, 10, 14)), id = await s.connect("auto");
  for (let i = 0; i < 3; i++) {
    // Rate limiting is covered independently; model time between these mock submissions.
    (s.service as any).budgets.clear();
    expect((await s.service.sendMessage(caller, id, message(`many-${i}`))).state).toBe("sent");
  }
  // Their history kept: a replay answers as it ended, sending nothing.
  expect((await s.service.sendMessage(caller, id, message("many-2"))).state).toBe("sent");
  // Past retention their records go; their request ids stay used.
  s.store.approvals.prune(Date.UTC(2026, 10, 14) + 31 * 86400_000);
  expect(s.service.list("home").sends).toEqual([]);
  await expect(s.service.sendMessage(caller, id, message("many-0"))).rejects.toThrow("its message history has expired. No message was resent.");
  expect(s.calls.filter(c => c.op === "send")).toHaveLength(3);
  (s.service as any).budgets.clear();
  expect((await s.service.sendMessage(caller, id, message("after"))).state).toBe("sent");
  await s.service.save("home", config(), id);
  (s.service as any).budgets.clear();
  const call = s.service.sendMessage(caller, id, message("pending-after-history"));
  const p = await s.pending();
  expect(s.service.list("home").sends.map((each) => each.id)[0]).toBe(p.id);
  await s.decide(p.id, "deny"); await call;
  // Another service over the same records (a restart): the request ids are the records', not its memory's.
  const restarted = new MailConnectors(s.store, { files: s.files, driver: s.driver, writes: s.writes, bindings: s.bindings }); restarted.setHouses([s.house]);
  await expect(restarted.sendMessage(caller, id, message("many-1"))).rejects.toThrow("already used");
  expect(s.calls.filter(c => c.op === "send")).toHaveLength(4);
});

test("a send is its bot's incarnation's: a bot made again under the name sees none of the deleted one's, nor replays them; the owner's record stays", async () => {
  const store = new SqliteStore(":memory:");
  let incarnation = "first";
  const files = { read: async () => Buffer.from("bytes"), save: async () => ".household/inbox/x" };
  const driver: MailDriver = async (_c, op) => op === "compose" ? { raw: "fixed" } : op === "send" ? { delivery: "sent" } : { ok: true };
  const service = new MailConnectors(store, { files, driver, writes: new ConnectorWrites(store), incarnation: (c) => (c.pet === "alice" ? incarnation : "bob-1"), bindings: recordedBindings(store, (_house, pet) => (pet === "alice" ? incarnation : "bob-1")) });
  const house: House = { name: "home", pets: [{ name: "alice" }, { name: "bob" }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
  service.setHouses([house]);
  const id = (await service.save("home", config("auto"))).id;
  expect((await service.sendMessage(caller, id, message())).state).toBe("sent");
  expect(service.sendStatus(caller)).toHaveLength(1);
  service.forgetBot("home", "alice", "first");
  incarnation = "second";
  // The new bot, bound again by its owner.
  await service.save("home", config("auto"), id);
  expect(service.sendStatus(caller)).toEqual([]);
  await expect(service.sendMessage(caller, id, message())).rejects.toThrow("clientRequestId was already used; choose a new ID");
  // The owner's list keeps it.
  expect(service.list("home").sends.map(({ state, pet }) => `${pet}:${state}`)).toEqual(["alice:sent"]);
});

test("an attachment download held past its bot's deletion and a new bot made under the name saves nothing into the new one's home (the save every connector shares)", async () => {
  const homes = tempDir();
  mkdirSync(join(homes, "household.home.alice.home"), { recursive: true }); // the new one's home
  // Who the name is: the bot that asked, then (deleted, made again) another; a handle checks it again under the home's lock.
  let current = "first";
  const access = new HomeAccess(new HomeLocks(), () => current, async (_house, _pet, admitted) => { if (admitted !== current) throw new Error("bot not found: it was deleted since this was asked"); });
  const s = setup();
  const service = new MailConnectors(s.store, { files: { read: async () => Buffer.from(""), save: access.inboxSaver(new PetInboxFiles(homes)) }, driver: s.driver, writes: s.writes, bindings: s.bindings });
  service.setHouses([s.house]);
  const id = (await service.save("home", config())).id;
  const ref = ((await service.request(caller, id, "messages.search", {})).data as MailSearchPage).items[0]!.ref;
  let downloading!: () => void;
  const started = new Promise<void>((resolve) => { downloading = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  s.behavior(async (_config, op) => {
    if (op === "attachments.download") { downloading(); await held; return { filename: "report.txt", contentType: "text/plain", data: Buffer.from("hello").toString("base64") }; }
    return { ok: true };
  });
  const download = service.request({ ...caller, incarnation: "first" }, id, "attachments.download", { ref, attachment: "1" });
  await started;
  current = "second";
  release();
  await expect(download).rejects.toThrow();
  expect(readdirSync(join(homes, "household.home.alice.home"))).toEqual([]);
});

test("every end of a send the owner was asked about reaches its card: sent, denied, refused after approval, and cancelled while it waited", async () => {
  const ends: { state: string; approved: boolean; line: string }[] = [];
  let answer: "approved" | "denied" = "approved";
  let during: (() => Promise<void>) | undefined;
  const approval: MailApproval = {
    ask: async () => { await during?.(); return answer; },
    settled: (_caller, send) => void ends.push({ state: send.state, approved: send.approved === true, line: mailApprovalResult(send, new Date("2026-12-20T08:41:00Z"), "Europe/Madrid").line }),
  };
  const s = setup(undefined, undefined, approval), id = await s.connect();
  await s.service.sendMessage(caller, id, message("sent"));
  answer = "denied";
  await s.service.sendMessage(caller, id, message("denied"));
  answer = "approved";
  s.behavior(async (_c, op, params) => (op === "compose" ? { raw: Buffer.from(JSON.stringify(params)).toString("base64") } : op === "send" ? { delivery: "not-sent", error: "recipients-refused" } : { ok: true }));
  await s.service.sendMessage(caller, id, message("refused"));
  // The connection changes while the owner is asked: the send is cancelled, and its card says it was not sent.
  during = async () => { await s.service.save("home", { ...config(), title: "Renamed" }, id); };
  await s.service.sendMessage(caller, id, message("changed"));
  expect(ends).toEqual([
    { state: "sent", approved: true, line: "Sent ✓ 09:41" },
    { state: "denied", approved: false, line: "Not sent" },
    { state: "failed", approved: true, line: "Failed: SMTP refused one or more recipients. No message data was sent to any recipient." },
    { state: "cancelled", approved: false, line: "Not sent: the request closed" },
  ]);
});

test("a mailbox change asked for approval is durable: carried out by name from its record (a draft composed with the record's id as seed); bound to the connection as it was (another revision cancels it); a failure before the server was reached is failed, one after may have changed the mailbox", async () => {
  for (const scene of ["draft", "changed", "unreached", "after", "before-login", "session"] as const) {
    let answer!: (value: "approved") => void;
    const s = setup(undefined, undefined, undefined, { ask: async () => new Promise((resolve) => { answer = resolve; }) });
    const id = await s.connect("approval", { writePolicy: "approval", allowManage: true });
    const call = scene === "draft" ? s.service.request(caller, id, "drafts.save", { to: ["ann@example.test"], subject: "Draft", text: "Body" }, undefined, `d-${scene}`)
      : s.service.request(caller, id, "mailboxes.create", { mailbox: "New folder" }, undefined, `m-${scene}`);
    void call.catch(() => {});
    await waitFor(() => s.store.approvals.list().some((record) => record.state === "pending"));
    const record = s.store.approvals.list()[0]!;
    expect(record.durable).toBe(true);
    expect(record.accountId).toMatch(/^[a-f0-9]{64}:[0-9a-f-]{36}$/);
    if (scene === "changed") {
      const items = JSON.parse(s.store.get("house.connectors.mail.v1")!) as { revision: string }[];
      s.store.set("house.connectors.mail.v1", JSON.stringify(items.map((item) => ({ ...item, revision: "another-revision" }))));
    }
    if (scene === "unreached") s.behavior(async () => { throw new MailTransportError("authentication"); });
    if (scene === "after") s.behavior(async () => { throw new MailTransportError("imap-operation"); });
    // TLS failing as it connects: nothing reached the mailbox. The connection broken once logged in: it may have.
    if (scene === "before-login") s.behavior(async () => { throw new MailTransportError("tls"); });
    if (scene === "session") s.behavior(async () => { throw new MailTransportError("session"); });
    const before = s.calls.length;
    answer("approved");
    if (scene === "draft") {
      await call;
      const [compose, save] = s.calls.slice(before);
      expect(compose).toMatchObject({ op: "compose", params: { seed: record.id, to: ["ann@example.test"], subject: "Draft", text: "Body", messageId: JSON.parse(record.basis!).content.messageId } });
      expect(save).toMatchObject({ op: "drafts.save", params: { mailbox: "Drafts" } });
      continue;
    }
    await expect(call).rejects.toThrow();
    expect({ scene, state: s.store.approvals.list()[0]!.state }).toEqual({ scene, state: scene === "changed" ? "cancelled" : scene === "unreached" || scene === "before-login" ? "failed" : "unknown" });
    if (scene === "changed") expect(s.calls.slice(before).some((each) => each.op === "mailboxes.create")).toBe(false);
  }
});

test("N1, M6: every write (a new connection, an access edit, its settings saved again, a bot's deletion) leaves Email's list as v0.21 and v0.20 read it, bound to no bot; a restart keeps every binding; a write of real names throws, nothing written", async () => {
  const s = setup();
  const placed = s.house.pets;
  const id = await s.connect("auto", { allowManage: true });
  expectOlderReadersBindNoBot(s.store, "mail", placed);
  expect(s.service.list("home").connections[0]).toMatchObject({ pets: ["alice"], sendPolicy: "auto", allowManage: true, writePolicy: "auto" });
  s.service.setAccess("home", id, ["alice", "bob"], "approval");
  expect(s.service.list("home").connections[0]).toMatchObject({ pets: ["alice", "bob"], sendPolicy: "approval", allowManage: true, writePolicy: "approval" });
  expectOlderReadersBindNoBot(s.store, "mail", placed);
  await s.service.save("home", { ...config("approval"), pets: ["alice", "bob"], draftsFolder: "Entwürfe" }, id);
  expectOlderReadersBindNoBot(s.store, "mail", placed);
  s.service.forgetBot("home", "bob");
  expectOlderReadersBindNoBot(s.store, "mail", placed);
  expect(restartedBots(s.store, [s.house], "mail", (_house, pet) => s.lives.get(pet))).toEqual({ adopted: 0, bots: { [id]: ["alice"] } });
  // Read only takes sending and mailbox changes off with it.
  s.service.setAccess("home", id, ["alice"], "disabled");
  expect(s.service.list("home").connections[0]).toMatchObject({ sendPolicy: "disabled", allowManage: false, writePolicy: "disabled" });
  const raw = unmarked(s.store, "mail", ["alice"]);
  expect(() => s.service.setHouses([s.house])).toThrow("Household was about to store the bots or access of a mail connection in its list (an entry names bots); nothing was written");
  expect(s.store.get("house.connectors.mail.v1")).toBe(raw);
});

test("a mail connection saved from a stale form (a bot taken off it since) is refused in words: the bot gets no access back; the list's revision saves (Opus M2, GPT)", async () => {
  const s = setup(), id = await s.connect("approval", { pets: ["alice", "bob"] });
  const opened = s.service.list("home").connections[0]!;
  expect(opened.accessRevision).toMatch(/^[0-9a-f]{16}$/);
  const keep = { imap: { ...endpoint, password: "" }, smtp: { ...endpoint, port: 1025, password: "" } };
  // Another tab takes bob off.
  await s.service.save("home", { ...config(), ...keep, pets: ["alice"] }, id, opened.accessRevision);
  expect(s.bindings.bots("mail", "home", id)).toEqual(["alice"]);
  // The first form, still showing bob, changes the title only.
  await expect(s.service.save("home", { ...config(), ...keep, title: "Renamed", pets: ["alice", "bob"] }, id, opened.accessRevision)).rejects.toThrow("This connection's bots or access changed since you looked");
  expect(s.bindings.bots("mail", "home", id)).toEqual(["alice"]);
  expect(s.service.list("home").connections[0]!.title).toBe("Mail");
  await s.service.save("home", { ...config(), ...keep, title: "Renamed", pets: ["alice"] }, id, s.service.list("home").connections[0]!.accessRevision);
  expect(s.service.list("home").connections[0]!.title).toBe("Renamed");
  // Through the route: the revision beside the settings, 409 once stale.
  const routes = mailConnectorRoutes(s.service);
  const put = (body: unknown) => routes(new Request(`http://x/api/houses/home/connectors/mail/${id}`, { method: "PUT", body: JSON.stringify(body) }));
  await expect(put({ ...config(), ...keep, pets: ["alice", "bob"], accessRevision: opened.accessRevision })).rejects.toThrow("changed since you looked");
  expect(s.bindings.bots("mail", "home", id)).toEqual(["alice"]);
});

test("a mail save from a stale form can't turn a grant back on (mailbox changes turned off since), and an access change can't go to another mailbox than the one shown under the same id (GPT r2 H1)", async () => {
  const s = setup();
  const id = await s.connect("auto", { writePolicy: "auto", allowManage: true });
  const keep = { imap: { ...endpoint, password: "" }, smtp: { ...endpoint, port: 1025, password: "" } };
  const opened = s.service.list("home").connections[0]!;
  expect(opened.allowManage).toBe(true);
  // Another tab turns mailbox changes off (the bots and the access kept).
  await s.service.save("home", { ...config("auto"), ...keep, writePolicy: "auto", allowManage: false }, id, opened.accessRevision);
  expect(s.service.list("home").connections[0]!.allowManage).toBe(false);
  // The first form, still showing them on, changes only its title: refused, they stay off.
  await expect(s.service.save("home", { ...config("auto"), ...keep, writePolicy: "auto", allowManage: true, title: "Renamed" }, id, opened.accessRevision)).rejects.toThrow("changed since you looked");
  expect(s.service.list("home").connections[0]!).toMatchObject({ allowManage: false, title: "Mail" });
  // The generic access route, for the mailbox it was read for: the same id holding another mailbox now is refused.
  const routes = mailConnectorRoutes(s.service);
  const shown = routes.summary("home").accounts[0]!;
  expect(shown.accessRevision).toBe(s.service.list("home").connections[0]!.accessRevision);
  await s.service.save("home", { ...config("auto"), email: "other@example.test", imap: { ...endpoint, username: "other@example.test" }, smtp: { ...endpoint, port: 1025, username: "other@example.test" }, writePolicy: "auto", allowManage: false }, id);
  const access = connectorAccessRoutes([{ provider: "mail", label: "Email", routes, access: (house: string, at: string, pets: string[], policy?: ConnectorWritePolicy) => s.service.setAccess(house, at, pets, policy) } as never], s.bindings as never);
  const patch = (body: unknown) => access(new Request(`http://x/api/houses/home/connectors/mail/${id}/access`, { method: "PATCH", body: JSON.stringify(body) }));
  await expect(patch({ pets: ["alice", "bob"], accessRevision: shown.accessRevision })).rejects.toThrow("changed since you looked");
  expect(s.bindings.bots("mail", "home", id)).toEqual(["alice"]);
  expect((await patch({ pets: ["alice", "bob"], accessRevision: routes.summary("home").accounts[0]!.accessRevision }))!.status).toBe(200);
  expect(s.bindings.bots("mail", "home", id)).toEqual(["alice", "bob"]);
});
