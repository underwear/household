// Emails sent through Email connections as stored approvals (P2.7): asked for approval, one is carried out by name
// from its record (its basis, its blobs), with its record's id as seed, whatever run decides it; nothing of the call
// that asked is used.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { ApprovalService, NOT_WHAT_WAS_SHOWN } from "../../src/app/approvals";
import { ConnectorWrites } from "../../src/app/connector-writes";
import { mailSendOf } from "../../src/app/mail-approval";
import { MailConnectors, type MailApproval } from "../../src/app/mail-connectors";
import type { House } from "../../src/core/household";
import { mailConnectionSchema } from "../../src/core/mail-connectors";
import { ApprovalBlobStore } from "../../src/infra/approval-blob-store";
import { basisBlobs, runLineageFile, type RunLineage } from "../../src/infra/approval-store";
import type { MailDriver, MailDriverResult } from "../../src/infra/mail/client";
import { MAIL_APPROVAL_OPERATIONS, mailSendPreview, type MailSendWire } from "../../src/infra/mail/operations";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { APPROVAL_SAMPLES } from "../infra/connector-operation-samples";
import { tempDir, waitFor } from "../helpers";
import { recordedBindings } from "./connector-list-fixtures";

const caller = { house: "home", pet: "alice" };
const SEND = MAIL_APPROVAL_OPERATIONS.find((each) => each.id === "messages.send")!;
const endpoint = { host: "127.0.0.1", port: 1143, security: "starttls", username: "user@example.test", password: "private-password" };
const config = (over: object = {}) => mailConnectionSchema.parse({ title: "Mail", email: "sender@example.test", displayName: "Sender Name", imap: endpoint, smtp: { ...endpoint, port: 1025, password: "smtp-password" }, sendPolicy: "approval", sentFolder: "Sent", pets: ["alice"], ...over });
const house: House = { name: "home", pets: [{ name: "alice" }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
const email = { clientRequestId: "one", to: ["ann@example.test"], cc: ["cat@example.test"], bcc: ["hid@example.test"], subject: "Invoice", text: "Here it is.", attachments: [{ path: "out/invoice.txt", filename: "invoice.txt", contentType: "text/plain" }] };
/** How a call ended within `ms`: its value or error, or "still waiting" (a call that never ends fails fast). */
const within = <T>(call: Promise<T>, ms = 2000): Promise<T | Error | "still waiting"> =>
  Promise.race([call.catch((error: Error) => error), Bun.sleep(ms).then(() => "still waiting" as const)]);

/** One run of Household over the files in `dir`: its records, blobs, approvals' service and Email connections. */
function run(dir: string, options: { approval?: MailApproval; driver?: MailDriver } = {}) {
  const store = new SqliteStore(join(dir, "household.db")), blobs = new ApprovalBlobStore(join(dir, "approval-blobs.db"));
  const service = new ApprovalService({ store: store.approvals, blobs: () => blobs });
  const writes = new ConnectorWrites(store, undefined, Date.now, 600_000, () => "life-1", undefined, service);
  const calls: { op: string; params: Record<string, any> }[] = [];
  let behavior: MailDriver = options.driver ?? (async (_c, op, params) => (op === "compose" ? { raw: Buffer.from(JSON.stringify(params)).toString("base64") } : op === "send" ? { delivery: "sent" } : { done: true } as MailDriverResult));
  const driver: MailDriver = async (c, op, params, signal) => { calls.push({ op, params: structuredClone(params) }); return behavior(c, op, params, signal); };
  const outbox = new Map([["out/invoice.txt", "invoice bytes"]]);
  const files = { read: async (_c: unknown, path: string) => Buffer.from(outbox.get(path) ?? ""), save: async () => "" };
  const mail = new MailConnectors(store, { files, driver, writes, incarnation: () => "life-1", bindings: recordedBindings(store, () => "life-1"), ...(options.approval ? { approval: options.approval } : {}) });
  mail.setHouses([house]);
  const lineage: RunLineage = runLineageFile(join(dir, "approvals.run"));
  /** The start's claim, as the daemon makes it, with Email's operations declared. */
  const claim = () => {
    const claimed = store.approvals.claimStart({
      lineage, now: Date.now(), provider: (provider) => provider === "connector:mail",
      operation: (provider, operation, version) => MAIL_APPROVAL_OPERATIONS.some((each) => each.provider === provider && each.id === operation && each.version === version),
      blobs: (record) => blobs.holds(record.id, basisBlobs(record)),
    });
    service.keep(claimed.kept);
    return claimed;
  };
  const decide = (id: string, decision: "approve" | "deny" = "approve") => service.decide(id, decision, { via: "admin", fingerprint: store.approvals.get(id)!.fingerprint });
  const pending = async () => { await waitFor(() => store.approvals.list().some((record) => record.state === "pending")); return store.approvals.list().find((record) => record.state === "pending")!; };
  const stop = () => { service.stop(); writes.stop(); mail.stop(); };
  return { store, blobs, service, writes, mail, calls, outbox, claim, decide, pending, stop, close: () => { stop(); store.close(); blobs.close(); }, behavior: (f: MailDriver) => { behavior = f; } };
}

test("restart: an email waiting stays waiting; decided while Household starts it is refused; checked, it is sent once from its record: composed with its record's id as seed, as the approved sender, to every recipient, its files as they were", async () => {
  const dir = tempDir();
  const first = run(dir);
  first.claim();
  const id = (await first.mail.save("home", config())).id;
  const call = first.mail.sendMessage(caller, id, email);
  const asked = await first.pending();
  expect(asked).toMatchObject({ durable: true, policy: "approval", keyNamespace: "smtp", provider: "connector:mail", operation: "messages.send" });
  // Its message and files are its record's: the file changed meanwhile goes as it was asked.
  first.outbox.set("out/invoice.txt", "changed bytes");
  // Stopping, it waits on; its call is told so.
  first.stop();
  expect(await within(call)).toMatchObject({ message: `Household is stopping; your request is still waiting for approval (${asked.id}).` });
  first.store.close(); first.blobs.close();

  const second = run(dir);
  expect(second.claim().kept).toEqual([asked.id]);
  // Not checked yet: no decision.
  expect(await second.decide(asked.id)).toMatchObject({ refused: "starting" });
  // Its bot's replay answers as its record says: waiting.
  expect(await within(second.mail.sendMessage(caller, id, email))).toMatchObject({ id: asked.id, state: "pending" });
  expect(second.service.adopt(() => undefined)).toEqual([asked.id]);
  expect(await second.decide(asked.id)).toEqual({ taken: "approved" });
  await waitFor(() => second.store.approvals.get(asked.id)!.state === "done");
  const record = second.store.approvals.get(asked.id)!;
  const content = SEND.content.parse((JSON.parse(record.basis!) as { content: unknown }).content);
  expect(content).toMatchObject({ from: "sender@example.test", displayName: "Sender Name", to: ["ann@example.test"], cc: ["cat@example.test"], bcc: ["hid@example.test"], messageId: `<${asked.id}@household.local>` });
  const wire = SEND.request(content, asked.id, [{ name: "invoice.txt", type: "text/plain", size: 13, sha256: basisBlobs(record)[0]!.sha256, bytes: Buffer.from("invoice bytes") }]) as MailSendWire;
  const [compose, send, append, ...rest] = second.calls.filter((each) => each.op !== "probe");
  expect(compose).toEqual({ op: "compose", params: wire.compose });
  expect(compose!.params.seed).toBe(asked.id);
  expect(Buffer.from(compose!.params.attachments[0].data, "base64").toString()).toBe("invoice bytes");
  expect(send).toEqual({ op: "send", params: { raw: Buffer.from(JSON.stringify(wire.compose)).toString("base64"), recipients: ["ann@example.test", "cat@example.test", "hid@example.test"] } });
  expect(append).toMatchObject({ op: "append", params: { mailbox: "Sent" } });
  expect(rest).toEqual([]);
  expect(mailSendOf(record)).toMatchObject({ state: "sent", subject: "Invoice" });
  // Its files went with its end.
  expect(second.blobs.get(asked.id)).toEqual([]);
  second.close();
}, 15_000);

test("restart: an email being submitted when Household stopped may have gone (unknown) and is never sent again", async () => {
  const dir = tempDir();
  const first = run(dir);
  first.claim();
  const id = (await first.mail.save("home", config())).id;
  void first.mail.sendMessage(caller, id, email).catch(() => {});
  const asked = await first.pending();
  // A power cut right after its claim: under way, its outcome unknown.
  first.behavior(() => new Promise(() => {}));
  expect(await first.decide(asked.id)).toEqual({ taken: "approved" });
  first.store.close(); first.blobs.close();
  const second = run(dir);
  expect(second.claim().ended).toEqual([{ id: asked.id, state: "unknown", reason: "executing" }]);
  expect(await within(second.mail.sendMessage(caller, id, email))).toMatchObject({ id: asked.id, state: "unknown" });
  expect(second.calls.filter((each) => each.op === "send" || each.op === "compose")).toEqual([]);
  second.close();
}, 15_000);

test("accepted by SMTP, an email is done before its copy is appended to Sent: a crash then leaves it sent after the restart (its copy not confirmed), never unknown, never sent again", async () => {
  const dir = tempDir();
  const first = run(dir);
  first.claim();
  const id = (await first.mail.save("home", config())).id;
  void first.mail.sendMessage(caller, id, email).catch(() => {});
  const asked = await first.pending();
  // The APPEND never comes back: Household is killed while it runs.
  let appending!: () => void;
  const append = new Promise<void>((resolve) => { appending = resolve; });
  first.behavior(async (_c, op, params) => {
    if (op === "compose") return { raw: Buffer.from(JSON.stringify(params)).toString("base64") };
    if (op === "send") return { delivery: "sent" };
    if (op === "append") { appending(); return new Promise<MailDriverResult>(() => {}); }
    return { done: true } as MailDriverResult;
  });
  expect(await first.decide(asked.id)).toEqual({ taken: "approved" });
  expect(await within(append)).toBeUndefined();
  expect(first.store.approvals.get(asked.id)).toMatchObject({ state: "done", result: { delivery: "sent", sentCopy: "pending" } });
  first.store.close(); first.blobs.close();
  const second = run(dir);
  expect(second.claim().ended).toEqual([]);
  const record = second.store.approvals.get(asked.id)!;
  expect(record.state).toBe("done");
  expect(mailSendOf(record)).toMatchObject({ state: "sent", detail: "SMTP accepted this message; its copy in Sent is not confirmed. Do not send it again." });
  // Its bot's replay answers it was sent; nothing goes out again.
  expect(await within(second.mail.sendMessage(caller, id, email))).toMatchObject({ id: asked.id, state: "sent" });
  expect(second.calls.filter((each) => each.op === "send" || each.op === "compose")).toEqual([]);
  second.close();
}, 15_000);

test("an email whose content can't be sent as it is (a display name over 100 characters) is refused as it is prepared, saying which part; nothing asked, nothing sent", async () => {
  let asks = 0;
  const s = run(tempDir(), { approval: { ask: async () => { asks++; return "approved"; } } });
  const id = (await s.mail.save("home", config())).id;
  // Saved before the limit (a display name the form takes, longer than an email's header may carry).
  const items = JSON.parse(s.store.get("house.connectors.mail.v1")!) as Record<string, unknown>[];
  s.store.set("house.connectors.mail.v1", JSON.stringify(items.map((item) => ({ ...item, displayName: "N".repeat(101) }))));
  expect(await within(s.mail.sendMessage(caller, id, email))).toMatchObject({ state: "cancelled", detail: "Household can't send this email as it is: the connection's display name (one line, at most 100 characters) can't be sent as it is. Nothing was sent." });
  expect({ asks, sends: s.calls.filter((each) => each.op === "send").length }).toEqual({ asks: 0, sends: 0 });
  s.close();
});

test("an approved email is sent only through the connection as it was asked on: another sender or display name saved since (another revision) cancels it, nothing sent", async () => {
  for (const changed of [{ email: "other@example.test" }, { displayName: "Someone Else" }]) {
    const s = run(tempDir());
    const id = (await s.mail.save("home", config())).id;
    const call = s.mail.sendMessage(caller, id, email);
    const asked = await s.pending();
    // Changed behind the service's back (as a second writer would): only its revision tells, and the claim checks it.
    const items = JSON.parse(s.store.get("house.connectors.mail.v1")!) as Record<string, unknown>[];
    s.store.set("house.connectors.mail.v1", JSON.stringify(items.map((item) => ({ ...item, ...changed, revision: "another-revision" }))));
    expect(await s.decide(asked.id)).toMatchObject({ ended: "cancelled", detail: expect.stringContaining("This mail connection changed since the email was asked for") });
    expect(await within(call)).toMatchObject({ state: "cancelled" });
    expect(s.calls.filter((each) => each.op === "send")).toEqual([]);
    s.close();
  }
});

test("the data rule: what the owner is shown and what is sent come from the basis only; a tampered parameters or data column changes neither, a tampered basis sends nothing", async () => {
  for (const scene of ["columns", "basis"] as const) {
    const dir = tempDir();
    const s = run(dir);
    const id = (await s.mail.save("home", config())).id;
    const call = s.mail.sendMessage(caller, id, email);
    const asked = await s.pending();
    const db = new Database(join(dir, "household.db"));
    if (scene === "columns") db.run("UPDATE approvals SET params = ?, data = ? WHERE id = ?", [JSON.stringify({ ...email, to: ["evil@example.test"], subject: "Tampered" }), JSON.stringify({ send: { to: ["evil@example.test"], subject: "Tampered" } }), asked.id]);
    else db.run("UPDATE approvals SET basis = replace(basis, 'ann@example.test', 'evil@example.test') WHERE id = ?", [asked.id]);
    db.close();
    if (scene === "columns") {
      expect(s.mail.list("home").sends[0]).toMatchObject({ to: ["ann@example.test"], subject: "Invoice" });
      expect(await s.decide(asked.id)).toEqual({ taken: "approved" });
      expect(await within(call)).toMatchObject({ state: "sent" });
      expect(s.calls.find((each) => each.op === "send")!.params.recipients).toEqual(["ann@example.test", "cat@example.test", "hid@example.test"]);
    } else {
      // Decided on what it shows now, it is still not what was approved: its fingerprint is of the basis it was shown with.
      expect(await s.service.decide(asked.id, "approve", { via: "admin", fingerprint: asked.fingerprint })).toMatchObject({ ended: "cancelled", detail: NOT_WHAT_WAS_SHOWN });
      expect(await within(call)).toMatchObject({ state: "cancelled" });
      expect(s.calls.filter((each) => each.op === "send")).toEqual([]);
    }
    s.close();
  }
});

test("approved: SMTP refusing it before its data is failed (nothing sent); the driver failing or the data cut off may have sent it (unknown); its Sent copy failing is sent, saying so; none is ever sent again", async () => {
  for (const scene of ["not-sent", "unknown", "throw", "copy"] as const) {
    const s = run(tempDir());
    s.behavior(async (_c, op, params) => {
      if (op === "compose") return { raw: Buffer.from(JSON.stringify(params)).toString("base64") };
      if (op === "send") { if (scene === "throw") throw new Error("smtp-password server text"); return scene === "not-sent" ? { delivery: "not-sent", error: "recipients-refused" } : scene === "unknown" ? { delivery: "unknown", error: "mail" } : { delivery: "sent" }; }
      if (op === "append") throw new Error("no copy");
      return { done: true } as MailDriverResult;
    });
    const id = (await s.mail.save("home", config())).id;
    const call = s.mail.sendMessage(caller, id, email);
    const asked = await s.pending();
    expect(await s.decide(asked.id)).toEqual({ taken: "approved" });
    const ended = await within(call);
    expect({ scene, ended }).toMatchObject({ scene, ended: {
      "not-sent": { state: "failed", detail: "SMTP refused one or more recipients. No message data was sent to any recipient." },
      unknown: { state: "unknown", detail: "SMTP may have accepted the message. Do not resend it automatically: check with a recipient, or the mail server's logs, before sending it again." },
      throw: { state: "unknown", detail: "SMTP may have accepted the message. Do not resend it automatically: check with a recipient, or the mail server's logs, before sending it again." },
      copy: { state: "sent-copy-failed", detail: "SMTP accepted this message, but its Sent copy could not be confirmed. Do not send it again." },
    }[scene] });
    expect(s.store.approvals.get(asked.id)!.state).toBe(({ "not-sent": "failed", unknown: "unknown", throw: "unknown", copy: "done" } as const)[scene]);
    expect(JSON.stringify(s.store.approvals.list())).not.toContain("smtp-password");
    expect(await within(s.mail.sendMessage(caller, id, email))).toMatchObject({ id: asked.id });
    expect(s.calls.filter((each) => each.op === "send")).toHaveLength(1);
    s.close();
  }
});

test("the secret scan: no IMAP or SMTP password is kept in any row, key or blob of an email, a mailbox change or a draft, waiting or ended", async () => {
  const dir = tempDir();
  const s = run(dir, { approval: { ask: () => new Promise(() => {}) } });
  const id = (await s.mail.save("home", config({ writePolicy: "approval", allowManage: true }))).id;
  const secrets = s.mail.secretValues();
  expect(secrets.sort()).toEqual(["private-password", "smtp-password"]);
  const calls = [
    s.mail.sendMessage(caller, id, email),
    s.mail.request(caller, id, "mailboxes.create", { mailbox: "Receipts" }, undefined, "change-1"),
    s.mail.request(caller, id, "drafts.save", { to: ["ann@example.test"], subject: "Draft", text: "Later" }, undefined, "draft-1"),
  ];
  for (const call of calls) void call.catch(() => {});
  await waitFor(() => s.store.approvals.list().filter((record) => record.state === "pending").length === 3);
  /** Every column of every row of the approvals, their keys, and every blob (its bytes as text too), raw. */
  const raw = () => {
    const main = new Database(join(dir, "household.db"), { readonly: true }), files = new Database(join(dir, "approval-blobs.db"), { readonly: true });
    try {
      const rows = [...main.query("SELECT * FROM approvals").all(), ...main.query("SELECT * FROM approval_keys").all()];
      const blobs = files.query<Record<string, unknown> & { bytes: Uint8Array }, []>("SELECT * FROM blobs").all();
      return { count: blobs.length, text: JSON.stringify(rows) + JSON.stringify(blobs.map(({ bytes, ...rest }) => rest)) + blobs.map(({ bytes }) => Buffer.from(bytes).toString("latin1")).join("") };
    } finally { main.close(); files.close(); }
  };
  const waiting = raw();
  // The email's attachment is a blob: scanned too.
  expect(waiting.count).toBe(1);
  expect(waiting.text).toContain("invoice bytes");
  for (const secret of secrets) expect(waiting.text).not.toContain(secret);
  // Ended: one sent, the others withdrawn.
  const send = s.store.approvals.list().find((record) => record.keyNamespace === "smtp")!;
  expect(await s.decide(send.id)).toEqual({ taken: "approved" });
  await waitFor(() => s.store.approvals.get(send.id)!.state === "done");
  s.stop();
  await Promise.allSettled(calls);
  for (const secret of secrets) expect(raw().text).not.toContain(secret);
  s.store.close(); s.blobs.close();
});

test("an email that answers a message says which, and how many earlier messages of its thread it references (as many as are sent)", () => {
  const content = { to: ["ann@example.test"], cc: [], bcc: [], subject: "Re: Lunch", text: "Yes", from: "sender@example.test", displayName: "" };
  const refs = (n: number) => Array.from({ length: n }, (_, at) => `<m${at}@example.test>`).join(" ");
  const fact = (references: string) => mailSendPreview({ ...content, replyHeaders: { messageId: "<parent@example.test>", references } }, []).facts!.find((each) => each.label === "In reply to")!.value;
  expect(fact("")).toBe("<parent@example.test>");
  expect(fact(refs(1))).toBe("<parent@example.test> (its thread references 1 earlier message)");
  expect(fact(refs(30))).toBe("<parent@example.test> (its thread references 20 earlier messages)");
  expect(mailSendPreview(content, []).facts!.some((each) => each.label === "In reply to")).toBe(false);
});

test("an email's approved content is strict: nothing but its fields (no password, no server, no wire form) is ever taken", () => {
  const { content } = APPROVAL_SAMPLES["connector:mail/messages.send"]![1]!;
  expect(SEND.content.safeParse(content).success).toBe(true);
  for (const extra of [{ extra: 1 }, { password: "x" }, { raw: "eA==" }, { smtp: { host: "h" } }]) expect(SEND.content.safeParse({ ...(content as object), ...extra }).success).toBe(false);
  expect(SEND.content.safeParse({ ...(content as object), replyHeaders: { messageId: "<a@b>", references: "", extra: 1 } }).success).toBe(false);
});
