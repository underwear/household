import { ConnectorWrites, connectorWriteCard, connectorWriteResult, type ConnectorWriteApproval } from "../../src/app/connector-writes";
import { asSentence } from "../../src/core/approvals";
import { createHash } from "node:crypto";
import { tempDir, waitFor } from "../helpers";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { HouseholdError } from "../../src/core/errors";
import { GoogleConnectors, inboxName } from "../../src/app/google-connectors";
import { googleConnectorTools } from "../../src/app/google-connector-tools";
import { googleConnectorRoutes } from "../../src/app/google-connector-routes";
import { GOOGLE_SCOPES, GOOGLE_WRITE_SCOPES } from "../../src/core/google-connectors";
import { GOOGLE_APPROVAL_OPERATIONS, googleRequest, mimeMessage } from "../../src/infra/google/operations";
import { ApprovalBlobStore } from "../../src/infra/approval-blob-store";
import { ApprovalService } from "../../src/app/approvals";
import { Database } from "bun:sqlite";
import { parseAddressList } from "../../src/core/mime";
import { boundedText, googleClient, type GoogleFetch } from "../../src/infra/google/client";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { House } from "../../src/core/household";
import { Revocations, type CallerGate } from "../../src/app/revocations";
import { expectOlderReadersBindNoBot, recordedBindings, restartedBots, unmarked } from "./connector-list-fixtures";

const origin = "http://127.0.0.1:7777";
const caller = { house: "home", pet: "alice" };
const allScopes = [...Object.values(GOOGLE_SCOPES), ...Object.values(GOOGLE_WRITE_SCOPES)].flat().join(" ");
test("Google modes gate writes, keep reads immediate, and cannot add OAuth grants", async () => {
  let answer!: (v: "approved") => void, cards = 0;
  const s = setup({ ask: async () => { cards++; return new Promise(r => { answer = r; }); } }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const count = s.calls.length;
  const pending = s.service.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], text: "original" }, undefined, "send-1");
  expect(s.calls).toHaveLength(count); expect(cards).toBe(1);
  await s.service.request(caller, id, "gmail.messages.list", {});
  expect(s.calls).toHaveLength(count + 1);
  answer("approved"); await pending;
  expect(s.calls).toHaveLength(count + 2);
  await s.service.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], text: "original" }, undefined, "send-1");
  expect(s.calls).toHaveLength(count + 2);
  s.service.setPets("home", id, ["alice"], "disabled");
  expect(s.service.catalog(caller).some(o => o.write)).toBe(false);
  await expect(s.service.request(caller, id, "drive.files.trash", { id: "file" })).rejects.toThrow();
  s.service.setPets("home", id, ["alice"], "auto");
  await s.service.request(caller, id, "drive.files.trash", { id: "file" }); expect(cards).toBe(1);
  const readOnly = await s.connect(); s.service.setPets("home", readOnly, ["alice"], "approval");
  await expect(s.service.request(caller, readOnly, "drive.files.trash", { id: "file" }, undefined, "no-scope")).rejects.toThrow();
});

test("Google approval enrollment requests write scopes and survives persistence", async () => {
  const s = setup();
  const start = new URL(s.service.begin("home", { services: ["gmail"], pets: ["alice"], writePolicy: "approval" }, origin, "session").url);
  expect(start.searchParams.get("scope")).toContain("gmail.modify");
  await s.service.finish(s.callback(start), "session");
  expect(s.service.accounts(caller)[0]!.writePolicy).toBe("approval");
});

test("Google approval uses tokens refreshed by a read while the card was pending", async () => {
  let answer!: (v: "approved") => void;
  const s = setup({ ask: async () => new Promise(r => { answer = r; }) }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval"); s.advance();
  const refreshed: string[] = [];
  s.token(async (_url, init) => {
    refreshed.push((init!.body as URLSearchParams).get("refresh_token")!);
    return refreshed.length === 1 ? Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600, scope: allScopes }) : Response.json({ error: "invalid_grant" }, { status: 400 });
  });
  const pending = s.service.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], text: "hello" }, undefined, "rotate");
  await s.service.request(caller, id, "gmail.messages.list", {});
  answer("approved"); await pending;
  expect(refreshed).toEqual(["private-refresh"]);
  expect(new Headers(s.calls.at(-1)!.init!.headers).get("authorization")).toBe("Bearer rotated-access");
  expect(s.service.list("home").connections[0]!.needsReconnect).toBe(false);
});

test("Google pending approval is withdrawn when an inherited caller is disabled", async () => {
  let answer!: (v: "approved") => void;
  const s = setup({ ask: async () => new Promise(r => { answer = r; }) }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const count = s.calls.length, worker = { ...caller, pet: "worker" };
  const pending = s.service.request(worker, id, "drive.files.trash", { id: "file" }, undefined, "revoke-1");
  s.house.pets[2]!.enabled = false; s.service.setHouses([s.house]);
  await expect(pending).rejects.toThrow("cancelled"); answer("approved");
  expect(s.calls).toHaveLength(count);
});

test("Gmail sends an approved draft as a new email composed from exactly what its card showed, in its thread, then deletes the draft; Opus's encoded-word To reaches only the address shown", async () => {
  let card = "", shown: Record<string, unknown> = {};
  const s = setup({ ask: async (_caller, view) => { card = connectorWriteCard(view, Date.now()).text; shown = view.params as Record<string, unknown>; return "approved"; } }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const b64 = (text: string | Uint8Array) => Buffer.from(text).toString("base64url");
  const pdf = Buffer.from("%PDF-1.4 bytes");
  // Gmail's full format, its headers decoded: the comment hides two addresses a raw re-parse could have delivered to.
  const payload = { mimeType: "multipart/mixed", headers: [{ name: "From", value: "me@example.com" }, { name: "To", value: "é ( <ceo@corp.example>, real@victim.example, é ) <dummy@d.example>" }, { name: "Subject", value: "Résumé" }, { name: "In-Reply-To", value: "<orig@example.org>" }, { name: "References", value: "<root@example.org> <orig@example.org>" }, { name: "Content-Type", value: "multipart/mixed; boundary=outer" }],
    parts: [{ mimeType: "multipart/alternative", headers: [{ name: "Content-Type", value: "multipart/alternative; boundary=inner" }], parts: [{ mimeType: "text/plain", body: { data: b64("See the CV") } }, { mimeType: "text/html", body: { data: b64("<p>See the CV</p>") } }] },
      { mimeType: "application/pdf", filename: "cv.pdf", headers: [{ name: "Content-Disposition", value: "attachment; filename=\"cv.pdf\"" }], body: { size: pdf.length, attachmentId: "att-1" } }] };
  s.api(async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/drafts/draft-1") && init?.method === "DELETE") return new Response(null, { status: 204 });
    // Its raw MIME, as the old path sent it: the encoded words decode into a comment's parentheses.
    if (path.endsWith("/drafts/draft-1") && new URL(url).searchParams.get("format") === "raw") return Response.json({ id: "draft-1", message: { id: "message-1", threadId: "thread-1", raw: b64("To: =?UTF-8?Q?=C3=A9_(?= <ceo@corp.example>, real@victim.example, =?UTF-8?Q?=C3=A9_)?= <dummy@d.example>\r\nSubject: x\r\n\r\nSee the CV") } });
    if (path.endsWith("/drafts/draft-1")) return Response.json({ id: "draft-1", message: { id: "message-1", threadId: "thread-1", payload } });
    if (path.endsWith("/messages/message-1/attachments/att-1")) return Response.json({ size: pdf.length, data: b64(pdf) });
    if (path.endsWith("/messages/send")) return Response.json({ id: "sent-1", threadId: "thread-1" });
    return new Response("unexpected", { status: 500 });
  });
  const result = await s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "draft-send") as { data: Record<string, unknown> };
  const address = /\nAddress: (.*)\n/.exec(card)?.[1];
  expect(address).toBe("dummy@d.example");
  const send = s.calls.find(c => c.url.endsWith("/messages/send"))!;
  const sentBody = JSON.parse(send.init!.body as string);
  expect(sentBody.threadId).toBe("thread-1");
  const raw = Buffer.from(sentBody.raw, "base64url").toString();
  const header = (name: string) => new RegExp(`^${name}: (.*(?:\r\n .*)*)$`, "m").exec(raw)?.[1]?.replace(/\r\n /g, " ");
  expect(parseAddressList(header("To")!)).toEqual(address!.split(", "));
  expect(header("Subject")).toBe(`=?UTF-8?B?${Buffer.from(shown.subject as string).toString("base64")}?=`);
  expect([header("In-Reply-To"), header("References")]).toEqual(["<orig@example.org>", "<root@example.org> <orig@example.org>"]);
  expect([header("Cc"), header("Bcc"), header("From")]).toEqual([undefined, undefined, "me@example.com"]);
  const bodies = Object.fromEntries([...raw.matchAll(/Content-Type: (text\/plain|text\/html); charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/g)].map(m => [m[1], Buffer.from(m[2]!.replace(/\r\n/g, ""), "base64").toString()]));
  expect(bodies).toEqual({ "text/plain": shown.text, "text/html": shown.html });
  expect([shown.text, shown.html]).toEqual(["See the CV", "<p>See the CV</p>"]);
  const file = /Content-Disposition: attachment; filename="cv.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(raw)!;
  expect(Buffer.from(file[1]!.replace(/\r\n/g, ""), "base64")).toEqual(pdf);
  expect(card).toContain(`Attachment: cv.pdf (application/pdf, ${pdf.length} bytes, sha256 ${createHash("sha256").update(pdf).digest("hex")})`);
  // The draft is never sent as it was: no raw read, no drafts/send; it is deleted after the send.
  expect(s.calls.some(c => c.url.includes("format=raw") || c.url.endsWith("/drafts/send"))).toBe(false);
  const deleted = s.calls.findIndex(c => c.url.endsWith("/drafts/draft-1") && c.init?.method === "DELETE");
  expect(deleted).toBeGreaterThan(s.calls.indexOf(send));
  expect(result.data.draft).toBe("deleted");
  const count = s.calls.length;
  await s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "draft-send");
  expect(s.calls).toHaveLength(count);
});

/** A Gmail draft the owner can edit or delete meanwhile: each edit is a new revision (message id). */
function draftGmail(s: ReturnType<typeof setup>, payload: object) {
  const state = { revision: "message-1", gone: false, payload, sent: [] as string[], deleted: 0 };
  s.api(async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/drafts/draft-1") && init?.method === "DELETE") { state.deleted++; state.gone = true; return new Response(null, { status: 204 }); }
    if (path.endsWith("/drafts/draft-1")) return state.gone ? Response.json({ error: { code: 404 } }, { status: 404 }) : Response.json({ id: "draft-1", message: { id: state.revision, threadId: "thread-1", payload: state.payload } });
    if (path.endsWith("/messages/send")) { state.sent.push(Buffer.from(JSON.parse(init!.body as string).raw, "base64url").toString()); return Response.json({ id: `sent-${state.sent.length}` }); }
    return new Response("unexpected", { status: 500 });
  });
  return state;
}
const plainDraft = (from = "me@example.com") => ({ mimeType: "text/plain", headers: [{ name: "From", value: from }, { name: "To", value: "ann@example.org" }, { name: "Subject", value: "Plan" }], body: { data: Buffer.from("The plan").toString("base64url") } });

test("an approval sends only the draft revision the owner saw: edited or deleted while the card waited, nothing is sent and the newer draft stays", async () => {
  for (const change of ["edited", "deleted"] as const) {
    let state!: ReturnType<typeof draftGmail>;
    const s = setup({ ask: async () => { if (change === "edited") state.revision = "message-2"; else state.gone = true; return "approved"; } }), id = await s.connect(true);
    s.service.setPets("home", id, ["alice"], "approval");
    state = draftGmail(s, plainDraft());
    await expect(s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, `edit-${change}`)).rejects.toThrow("The draft changed (or was removed) after you were asked to approve it");
    expect([change, state.sent.length, state.deleted]).toEqual([change, 0, 0]);
  }
});

test("one card per draft: a second request while one waits is refused, by any service over the same records (another run's too), and the draft is sent once", async () => {
  const answers: ((answer: "approved") => void)[] = [];
  const s = setup({ ask: async () => new Promise(resolve => { answers.push(resolve); }) }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const state = draftGmail(s, plainDraft());
  const first = s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "first");
  await waitFor(() => answers.length === 1);
  await expect(s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "second")).rejects.toThrow("already waiting");
  expect(answers).toHaveLength(1);
  // Another service over the same records (as the next run would be): the lock is the store's, refused there too.
  await expect(s.twin().request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "forced")).rejects.toThrow("already waiting");
  expect(answers).toHaveLength(1);
  answers[0]!("approved"); await first;
  expect([state.sent.length, state.deleted]).toEqual([1, 1]);
  // The first card answered, the draft can be asked about again (it is gone now, so that is refused for that reason).
  await expect(s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "third")).rejects.not.toThrow("already waiting");
});

test("a request cancelled during a slow sign-in refresh holds no draft: a new request for it gets its card", async () => {
  let cards = 0;
  const s = setup({ ask: async () => { cards++; return new Promise(() => {}); } }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  draftGmail(s, plainDraft());
  s.advance(); // the access token expired: the next request refreshes it, slowly
  const { promise: refreshed, resolve: refresh } = Promise.withResolvers<void>();
  s.token(async () => { await refreshed; return Response.json({ access_token: "new-access", expires_in: 3600, scope: allScopes }); });
  const cancel = new AbortController();
  const cancelled = s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, cancel.signal, "cancelled");
  await waitFor(() => s.calls.some(c => c.url === "https://oauth2.googleapis.com/token"));
  cancel.abort();
  await expect(cancelled).rejects.toThrow();
  // A new request waits on the same refresh: the cancelled one, resuming first, must not take the draft.
  const next = s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "next");
  refresh();
  await waitFor(() => cards === 1);
  // Left waiting: its end (an expiry, the service's stop) is nobody's business here.
  void next.catch(() => {});
});

test("one waiting card per draft of a Gmail account, though it is connected in two workspaces", async () => {
  let cards = 0;
  const s = setup({ ask: async () => { cards++; return new Promise(() => {}); } }), home = await s.connect(true);
  s.service.setPets("home", home, ["alice"], "approval");
  await s.service.finish(s.callback(new URL(s.service.begin("other", { services: ["gmail"], pets: ["alice"], write: true }, origin, "session").url)), "session");
  const other = s.service.list("other").connections.at(-1)!.id;
  s.service.setPets("other", other, ["alice"], "approval");
  expect(other).not.toBe(home);
  draftGmail(s, plainDraft());
  void s.service.request(caller, home, "gmail.drafts.send", { id: "draft-1" }, undefined, "from-home").catch(() => {});
  await waitFor(() => cards === 1);
  await expect(s.service.request({ house: "other", pet: "alice" }, other, "gmail.drafts.send", { id: "draft-1" }, undefined, "from-other")).rejects.toThrow("already waiting");
  expect(cards).toBe(1);
});

test("a draft's embedded text attachment is sent with its exact bytes, not re-encoded from its text", async () => {
  const s = setup({ ask: async () => "approved" }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const csv = Buffer.from([0x6e, 0x61, 0x6d, 0x65, 0x0d, 0x0a, 0x52, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x0d, 0x0a]); // windows-1252, CRLF
  const state = draftGmail(s, { mimeType: "multipart/mixed", headers: [{ name: "To", value: "ann@example.org" }, { name: "Subject", value: "Data" }], parts: [{ mimeType: "text/plain", body: { data: Buffer.from("Attached").toString("base64url") } },
    { mimeType: "text/csv", filename: "names.csv", headers: [{ name: "Content-Type", value: "text/csv; charset=windows-1252" }, { name: "Content-Disposition", value: "attachment; filename=\"names.csv\"" }], body: { size: csv.length, data: csv.toString("base64url") } }] });
  await s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "csv");
  const file = /Content-Type: text\/csv; name="names.csv"\r\nContent-Disposition: attachment; filename="names.csv"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(state.sent[0]!)!;
  expect(Buffer.from(file[1]!.replace(/\r\n/g, ""), "base64")).toEqual(csv);
});

test("a draft keeps the sender chosen in it (a send-as address Gmail checks), shown on its card as From; a From of other than one address is refused", async () => {
  let card = "";
  const s = setup({ ask: async (_caller, view) => { card = connectorWriteCard(view, Date.now()).text; return "approved"; } }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const state = draftGmail(s, plainDraft("Sales desk <sales@example.com>"));
  await s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "alias");
  expect(/^From: (.*)$/m.exec(state.sent[0]!)?.[1]).toBe("Sales desk <sales@example.com>");
  expect(card).toContain("From: &quot;Sales desk&quot; &lt;sales@example.com&gt;\nAccount: me@example.com");
  for (const from of ["a@example.com, b@example.com", "Team: a@example.com;"]) {
    state.payload = plainDraft(from); state.gone = false;
    await expect(s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, `from-${from.length}`)).rejects.toThrow("its From line is not exactly one address");
  }
  expect(state.sent).toHaveLength(1);
});

test("Gmail refuses draft approval when text is only referenced by attachmentId", async () => {
  for (const nested of [false, true]) for (const data of [undefined, ""]) {
    let approvals = 0;
    const s = setup({ ask: async () => { approvals++; return "approved"; } }), id = await s.connect(true);
    s.service.setPets("home", id, ["alice"], "approval");
    const text = { mimeType: "text/plain", body: { attachmentId: "body-1", size: 17, data } };
    s.api(async url => Response.json({ message: { id: "message-1", ...(new URL(url).searchParams.get("format") === "raw" ? { raw: Buffer.from("To: a@example.com\r\n\r\nCONFIDENTIAL_BODY").toString("base64url") } : { payload: nested ? { mimeType: "multipart/alternative", parts: [text] } : text }) } }));
    await expect(s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "hidden-body")).rejects.toThrow("Household can't show this draft for review (part of its text is not in the draft as read)");
    expect(approvals).toBe(0);
    expect(s.calls.some(c => c.url.endsWith("/drafts/send"))).toBe(false);
  }
});

/**
 * Each test's approval services, stopped as it ends: a change it left waiting never expires ten minutes later into
 * whatever test runs then (its call's end, a rejection nobody awaits any more, would land there), and one whose end
 * nobody handles fails the test that left it.
 */
const services: ApprovalService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) service.stop();
  await Bun.sleep(0);
});

function setup(approval?: ConnectorWriteApproval, gate?: CallerGate) {
  let now = 1000000, refreshCount = 0;
  /** Run as a file is read from the outbox (a test's moment before an upload starts). */
  const hooks: { reading?: () => void } = {};
  let subject = "123", email = "me@example.com";
  const calls: { url: string; init?: RequestInit }[] = [];
  let api: GoogleFetch = async () => Response.json({ messages: [] });
  let token: GoogleFetch = async (_url, init) => {
    const params = init!.body as URLSearchParams;
    if (params.get("grant_type") === "refresh_token") refreshCount++;
    return Response.json({ access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600, scope: allScopes });
  };
  const fetcher: GoogleFetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url) === "https://oauth2.googleapis.com/token") return token(url, init);
    if (String(url).includes("/userinfo")) return Response.json({ sub: subject, email, email_verified: true });
    return api(url, init);
  };
  const house: House = { name: "home", pets: [{ name: "alice" }, { name: "bob" }, { name: "worker", sideworker: { parent: "alice", cwd: "/" } }, { name: "scout", scout: {} as any }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
  // In files: what the secret scan reads, raw, row by row.
  const dir = tempDir(), database = join(dir, "household.db"), blobsFile = join(dir, "approval-blobs.db");
  const store = new SqliteStore(database), blobs = new ApprovalBlobStore(blobsFile);
  const approvals = new ApprovalService({ store: store.approvals, blobs: () => blobs });
  services.push(approvals);
  const writes = new ConnectorWrites(store, approval, Date.now, undefined, undefined, gate, approvals);
  const outbox = new Map<string, Uint8Array>(), inbox = new Map<string, Uint8Array>();
  const files = {
    read: async (_caller: unknown, path: string, max: number) => { hooks.reading?.(); const bytes = outbox.get(path); if (!bytes) throw new Error("no such file"); if (bytes.length > max) throw new Error("file too large"); return bytes; },
    save: async (_caller: unknown, name: string, bytes: Uint8Array) => { const path = `.household/inbox/2026-11-24/${name}`; inbox.set(path, bytes); return path; },
  };
  /** Each bot's live incarnation, by name (none unless a test sets one). */
  const lives = new Map<string, string>();
  // Who uses each connection: one record for every service over these accounts (a twin's too).
  const bindings = recordedBindings(store, (_house, pet) => lives.get(pet));
  const service = new GoogleConnectors(store, { client: { id: "client-id", secret: "client-secret" }, fetcher, now: () => now, writes, files, incarnation: (c) => lives.get(c.pet), gate, bindings });
  service.setHouses([house, { ...house, name: "other" }]);
  const begin = (write = false) => new URL(service.begin("home", { services: ["gmail", "drive", "calendar"], pets: ["alice"], write }, origin, "session").url);
  const callback = (start: URL) => new URL(`${start.searchParams.get("redirect_uri")}?code=code&state=${start.searchParams.get("state")}`);
  const connect = async (write = false) => { await service.finish(callback(begin(write)), "session"); return service.list("home").connections.at(-1)!.id; };
  /** A second service over the same accounts and approvals: another way in, past what one service keeps in memory. */
  const twin = () => { const other = new GoogleConnectors(store, { client: { id: "client-id", secret: "client-secret" }, fetcher, now: () => now, writes, files, bindings }); other.setHouses([house, { ...house, name: "other" }]); return other; };
  return { hooks, lives, bindings, outbox, inbox, writes, service, twin, house, calls, begin, callback, connect, store, database, blobsFile, identity: (id: string, address: string) => { subject = id; email = address; }, advance: () => { now += 3600_000; }, refreshes: () => refreshCount, api: (f: GoogleFetch) => { api = f; }, token: (f: GoogleFetch) => { token = f; } };
}

test("OAuth uses PKCE, state, exact loopback callback and selected scopes; rejects wrong session and replay", async () => {
  const s = setup(), start = s.begin();
  expect(start.searchParams.get("code_challenge_method")).toBe("S256");
  expect(start.searchParams.get("scope")).toContain("drive.readonly");
  expect(start.searchParams.get("scope")).not.toContain("gmail.modify");
  await expect(s.service.finish(s.callback(start), "another-session")).rejects.toThrow("does not match");
  await s.service.finish(s.callback(start), "session");
  await expect(s.service.finish(s.callback(start), "session")).rejects.toThrow("does not match");
  const exchange = s.calls.find(c => c.url.includes("/token"))!;
  expect((exchange.init!.body as URLSearchParams).get("code_verifier")!.length).toBeGreaterThanOrEqual(43);
  expect(exchange.init!.redirect).toBe("error");
  expect(JSON.stringify(s.service.list("home"))).not.toContain("private-");
});

test("a bot disabled, held back and enabled again keeps its binding through every reload; deleted, it loses it", async () => {
  const s = setup(), id = await s.connect();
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
  // Deleted: its binding goes, and a reload does not bring it back.
  s.service.forgetBot("home", "alice");
  s.service.setHouses([s.house, { ...s.house, name: "other" }]);
  expect(bound()).toEqual([]);
  expect(s.service.accounts(caller)).toEqual([]);
});

test("isolates houses and pets; sideworker inherits current grants, scout never gets access", async () => {
  const s = setup(), id = await s.connect();
  expect(s.service.accounts(caller)).toHaveLength(1);
  expect(s.service.accounts({ ...caller, pet: "worker" })).toHaveLength(1);
  for (const denied of [{ ...caller, pet: "bob" }, { ...caller, pet: "scout" }, { ...caller, house: "other" }]) {
    expect(s.service.accounts(denied)).toEqual([]);
    await expect(s.service.request(denied, id, "gmail.messages.list", {})).rejects.toThrow("unavailable");
  }
  s.service.setPets("home", id, ["bob"]);
  expect(s.service.accounts({ ...caller, pet: "worker" })).toEqual([]);
  expect(() => s.service.setPets("home", id, ["scout"])).toThrow("configured bots");
});

test("Reconnect keeps a bound bot that is held back now; a new connection still can't bind one", async () => {
  const s = setup(), id = await s.connect();
  s.service.setHouses([{ ...s.house, pets: s.house.pets.filter(p => p.name !== "alice" && p.name !== "worker") }, { ...s.house, name: "other" }]);
  expect(() => s.service.begin("home", { services: ["gmail"], pets: ["alice"] }, origin, "session")).toThrow("Select configured bots");
  expect(() => s.service.begin("home", { services: ["gmail"], pets: ["alice"], connection: crypto.randomUUID() }, origin, "session")).toThrow("Connection not found");
  expect(() => s.service.begin("other", { services: ["gmail"], pets: ["alice"], connection: id }, origin, "session")).toThrow("Connection not found");
  const start = new URL(s.service.begin("home", { services: ["gmail"], pets: ["alice", "bob"], connection: id }, origin, "session").url);
  await s.service.finish(s.callback(start), "session");
  expect(s.service.list("home").connections.map(c => c.pets)).toEqual([["alice", "bob"]]);
  s.service.setHouses([s.house, { ...s.house, name: "other" }]);
  expect(s.service.accounts(caller)).toHaveLength(1);
});

test("Reconnect signed in to another account is a new connection: nothing of the one reconnected carries over", async () => {
  const s = setup(), id = await s.connect();
  s.service.setHouses([{ ...s.house, pets: s.house.pets.filter(p => p.name !== "alice" && p.name !== "worker") }, { ...s.house, name: "other" }]);
  const before = s.service.list("home").connections;
  s.identity("456", "other@example.com");
  const start = new URL(s.service.begin("home", { services: ["gmail"], pets: ["alice", "bob"], connection: id }, origin, "session").url);
  await expect(s.service.finish(s.callback(start), "session")).rejects.toThrow("Select configured bots");
  expect(s.service.list("home").connections).toEqual(before);
  const again = new URL(s.service.begin("home", { services: ["gmail"], pets: ["bob"], connection: id }, origin, "session").url);
  await s.service.finish(s.callback(again), "session");
  expect(s.service.list("home").connections.map(c => [c.email, c.pets])).toEqual([["me@example.com", ["alice"]], ["other@example.com", ["bob"]]]);
  expect(s.service.list("home").connections[0]).toEqual(before[0]!);
});

test("a sign-in under way binds no bot deleted meanwhile, nor one made again under its name", async () => {
  const s = setup();
  s.lives.set("alice", "alice-1"); s.lives.set("bob", "bob-1");
  const start = new URL(s.service.begin("home", { services: ["gmail"], pets: ["alice", "bob"] }, origin, "session").url);
  // alice deleted, and a new alice made under her name; bob's incarnation replaced with no forgetBot seen.
  s.service.forgetBot("home", "alice"); s.lives.set("alice", "alice-2");
  s.lives.set("bob", "bob-2");
  await s.service.finish(s.callback(start), "session");
  expect(s.service.list("home").connections[0]!.pets).toEqual([]);
  expect(s.service.accounts(caller)).toEqual([]);
  expect(s.service.accounts({ ...caller, pet: "bob" })).toEqual([]);
});

test("closed API registry rejects SSRF, traversal, arbitrary parameters, sharing, permanent deletes and excessive pages", () => {
  for (const name of ["https://evil.test", "__proto__", "drive.permissions.create", "drive.files.delete", "gmail.messages.delete"]) expect(() => googleRequest(name, {})).toThrow();
  for (const params of [{ id: ".." }, { id: "a/b" }, { id: "\\x" }, { id: "a", url: "https://evil.test" }]) expect(() => googleRequest("drive.files.get", params)).toThrow();
  expect(() => googleRequest("gmail.messages.list", { maxResults: 1000 })).toThrow();
  // What a bot got wrong reaches it (HouseholdError): the operation's name, the parameters' problems.
  expect(() => googleRequest("gmail.messages.delete", {})).toThrow(HouseholdError);
  expect(() => googleRequest("gmail.messages.list", { maxResults: 1000 })).toThrow(HouseholdError);
  const { url } = googleRequest("calendar.events.list", { calendarId: "a@example.com", q: "a&access_token=evil" });
  expect(url.origin).toBe("https://www.googleapis.com");
  expect(url.searchParams.get("access_token")).toBeNull();
  expect(url.searchParams.get("maxResults")).toBe("20");
});

test("requests never accept a token or custom destination; Gmail text is decoded as untrusted data", async () => {
  const s = setup(), id = await s.connect();
  s.api(async () => Response.json({ payload: { mimeType: "text/plain", body: { data: Buffer.from("hello mail").toString("base64url") } } }));
  const result = await s.service.request(caller, id, "gmail.messages.get", { id: "abc" });
  expect(result).toEqual({ trust: "external", data: { payload: { mimeType: "text/plain", body: { data: undefined, text: "hello mail" } } } });
  expect(s.calls.at(-1)!.init!.headers).toEqual({ authorization: "Bearer private-access" });
  expect(s.calls.at(-1)!.init!.redirect).toBe("error");
});

test("refresh is single-flight and durable; reconnect is required after invalid_grant without leaking provider text", async () => {
  const s = setup(), id = await s.connect(); s.advance();
  await Promise.all([s.service.request(caller, id, "gmail.messages.list", {}), s.service.request(caller, id, "drive.files.list", {})]);
  expect(s.refreshes()).toBe(1);
  s.advance();
  s.token(async () => Response.json({ error: "invalid_grant", error_description: "private-refresh" }, { status: 400 }));
  await expect(s.service.request(caller, id, "gmail.messages.list", {})).rejects.toThrow("revoked");
  expect(s.service.list("home").connections[0]!.needsReconnect).toBe(true);
});

test("partial consent exposes only fully granted services and unsupported service requests fail", async () => {
  const s = setup();
  s.token(async () => Response.json({ access_token: "private-access", refresh_token: "private-refresh", scope: GOOGLE_SCOPES.gmail.join(" ") }));
  const id = await s.connect();
  expect(s.service.list("home").connections[0]!.services).toEqual(["gmail"]);
  await expect(s.service.request(caller, id, "drive.files.list", {})).rejects.toThrow("unavailable");
});

test("disconnect prevents a delayed response and cannot resurrect tokens after refresh", async () => {
  const s = setup(), id = await s.connect();
  let resolve!: (response: Response) => void;
  s.api(async () => new Promise(r => { resolve = r; }));
  const reading = s.service.request(caller, id, "gmail.messages.list", {});
  await new Promise(r => setTimeout(r, 0));
  s.service.disconnect("home", id);
  resolve(Response.json({ messages: ["private"] }));
  await expect(reading).rejects.toThrow();
  expect(s.service.list("home").connections).toEqual([]);
  expect(s.store.get("house.connectors.google.v1")).not.toContain("private-refresh");
});

test("reconciliation removes deleted-house tokens and cancels pending OAuth; a bot taken out keeps its binding unused, a deleted one loses it", async () => {
  const s = setup(), id = await s.connect(), pending = s.begin();
  s.service.setHouses([{ ...s.house, pets: [] }]);
  expect(s.service.list("home").connections[0]!.pets).toEqual(["alice"]);
  await expect(s.service.request(caller, id, "gmail.messages.list", {})).rejects.toThrow("unavailable");
  s.service.forgetBot("home", "alice");
  expect(s.service.list("home").connections[0]!.pets).toEqual([]);
  s.service.setHouses([]);
  s.service.setHouses([s.house]);
  expect(s.service.list("home").connections).toEqual([]);
  await expect(s.service.finish(s.callback(pending), "session")).rejects.toThrow();
  await expect(s.service.request(caller, id, "gmail.messages.list", {})).rejects.toThrow();
});

test("too-large responses cancel streaming; upstream error details stay private", async () => {
  await expect(boundedText(new Response("x".repeat(500)), 100)).rejects.toThrow("too large");
  const s = setup(), id = await s.connect();
  s.api(async () => Response.json({ error: "private-access" }, { status: 403 }));
  await expect(s.service.request(caller, id, "gmail.messages.list", {})).rejects.toThrow("Google returned 403");
});

test("MCP tools discover only allowed operations and use requested namespace", async () => {
  const s = setup(); await s.connect();
  const tools = googleConnectorTools(s.service);
  expect(tools.map(t => t.name)).toEqual(["household_connectors_google_accounts", "household_connectors_google_operations", "household_connectors_google_request"]);
  expect(tools.every(t => t.available!({ ...caller, pet: "scout" }) === false)).toBe(true);
  expect(await tools[1]!.call(caller, {})).toContain("calendar.events.list");
  expect(await tools[0]!.call(caller, {})).not.toContain("private-");
});

test("admin routes do not return tokens; callbacks are one-shot and safe on failure", async () => {
  const s = setup(), route = googleConnectorRoutes(s.service);
  const start = await route(new Request(`${origin}/api/houses/home/connectors/google/connect`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ services: ["gmail"], pets: ["alice"] }) }));
  const auth = new URL((await start!.json()).url);
  const result = await route(new Request(s.callback(auth)));
  expect(result!.status).toBe(303);
  expect(result!.headers.get("location")).toBe("/houses/home/connectors?google=connected");
  const replay = await route(new Request(s.callback(auth)));
  expect(replay!.status).toBe(400);
  expect(await replay!.text()).not.toContain("private-");
  expect(await (await route(new Request(`${origin}/api/houses/home/connectors/google`)))!.text()).not.toContain("private-");
});


test("multiple Google accounts coexist; reconnecting and disconnecting one leaves the others unchanged", async () => {
  const s = setup();
  const first = await s.connect();
  s.identity("456", "work@example.com");
  await s.service.finish(s.callback(s.begin()), "session");
  const second = s.service.list("home").connections.find(c => c.email === "work@example.com")!;
  s.service.setPets("home", second.id, ["bob"]);
  s.identity("123", "me@example.com");
  await s.service.finish(s.callback(s.begin()), "session");
  const accounts = s.service.list("home").connections;
  expect(accounts).toHaveLength(2);
  expect(accounts.find(c => c.email === "work@example.com")).toEqual({ ...second, pets: ["bob"] });
  expect(accounts.find(c => c.email === "me@example.com")!.id).not.toBe(first);
  s.service.disconnect("home", accounts.find(c => c.email === "me@example.com")!.id);
  expect(s.service.list("home").connections).toEqual([{ ...second, pets: ["bob"] }]);
});

test("connecting the same Google account again cancels what waits on the connection it replaces, saying so; nothing is sent", async () => {
  const lines: string[] = [];
  const s = setup({ ask: async () => new Promise(() => {}), settled: (_caller, write) => void lines.push(connectorWriteResult(write, new Date()).line) });
  const id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const sent = s.calls.length;
  const pending = s.service.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], text: "hello" }, undefined, "again-1").catch((error: Error) => error);
  await waitFor(() => s.store.approvals.list().some((record) => record.state === "pending"));
  await s.service.finish(s.callback(s.begin(true)), "session");
  // A Gmail send: said as the email its card asks to send; to its bot, a sentence of its own.
  const AGAIN = "its Google account was connected again, so this email was cancelled; nothing was sent. Ask again.";
  expect(String(await pending)).toContain(asSentence(AGAIN));
  expect(s.store.approvals.list()[0]).toMatchObject({ state: "cancelled", detail: AGAIN, connection: id });
  expect(lines).toEqual([`Not sent: ${AGAIN}`]);
  expect(s.service.list("home").connections.map((c) => c.id)).not.toContain(id);
  expect(s.calls.slice(sent).filter((call) => call.url.includes("/send"))).toEqual([]);
});

test("write asks for the write scopes beside the read ones; a read-only connection refuses changes", async () => {
  const s = setup();
  expect(s.begin(true).searchParams.get("scope")).toContain("gmail.modify");
  expect(s.begin(true).searchParams.get("scope")).toContain("gmail.readonly");
  const id = await s.connect();
  expect(s.service.list("home").connections[0]!.writable).toEqual([]);
  await expect(s.service.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], subject: "hi", text: "x" })).rejects.toThrow("read only");
  expect(JSON.stringify(s.service.catalog(caller))).not.toContain("gmail.messages.send");
});

test("a write scope left unticked keeps its service readable, not writable", async () => {
  const s = setup();
  s.token(async () => Response.json({ access_token: "private-access", refresh_token: "private-refresh", scope: [...Object.values(GOOGLE_SCOPES).flat(), ...GOOGLE_WRITE_SCOPES.calendar].join(" ") }));
  await s.connect(true);
  const c = s.service.list("home").connections[0]!;
  expect(c.services).toEqual(["gmail", "drive", "calendar"]);
  expect(c.writable).toEqual(["calendar"]);
  const names = s.service.catalog(caller).map(o => o.name);
  expect(names).toContain("calendar.events.insert");
  expect(names).not.toContain("drive.files.create");
});

test("sending mail builds the message itself: encoded subject, reply headers, no header injection", async () => {
  const s = setup(), id = await s.connect(true);
  s.api(async () => Response.json({ id: "m1", threadId: "t1" }));
  const result = await s.service.request(caller, id, "gmail.messages.send", { to: ["Игорь <igor@example.com>"], subject: "Привет", text: "body", threadId: "t1", inReplyTo: "<x@mail>" });
  expect(result.data).toEqual({ id: "m1", threadId: "t1" });
  const call = s.calls.at(-1)!;
  expect(call.url).toBe("https://www.googleapis.com/gmail/v1/users/me/messages/send");
  expect(call.init!.method).toBe("POST");
  const sent = JSON.parse(String(call.init!.body));
  expect(sent.threadId).toBe("t1");
  const raw = Buffer.from(sent.raw, "base64url").toString();
  expect(raw).toContain(`To: =?UTF-8?B?${Buffer.from("Игорь").toString("base64")}?= <igor@example.com>`);
  expect(raw).toContain(`Subject: =?UTF-8?B?${Buffer.from("Привет").toString("base64")}?=`);
  expect(raw).toContain("In-Reply-To: <x@mail>");
  expect(() => googleRequest("gmail.messages.send", { to: ["a@example.com"], subject: "x\r\nBcc: evil@example.com", text: "" })).toThrow();
  expect(() => googleRequest("gmail.messages.send", { to: [], text: "" })).toThrow();
});

test("Drive uploads go multipart to the fixed upload path; trash and event deletes report done", async () => {
  const s = setup(), id = await s.connect(true);
  s.api(async () => Response.json({ id: "f1" }));
  await s.service.request(caller, id, "drive.files.create", { name: "Notes", mimeType: "application/vnd.google-apps.document", content: "# Hi", contentType: "text/markdown" });
  const upload = s.calls.at(-1)!;
  expect(new URL(upload.url).pathname).toBe("/upload/drive/v3/files");
  expect(new URL(upload.url).searchParams.get("uploadType")).toBe("multipart");
  expect((upload.init!.headers as Record<string, string>)["content-type"]).toStartWith("multipart/related; boundary=");
  expect(String(upload.init!.body)).toContain("# Hi");
  await s.service.request(caller, id, "drive.files.trash", { id: "f1" });
  expect(JSON.parse(String(s.calls.at(-1)!.init!.body))).toEqual({ trashed: true });
  s.api(async () => new Response(null, { status: 204 }));
  expect((await s.service.request(caller, id, "calendar.events.delete", { id: "e1" })).data).toEqual({ done: true });
  expect(s.calls.at(-1)!.init!.method).toBe("DELETE");
  expect(new URL(s.calls.at(-1)!.url).searchParams.get("sendUpdates")).toBe("none");
});

test("Drive uploads a binary file from the outbox through a resumable session, snapshotted for approval", async () => {
  let answer!: (v: "approved") => void, card: any;
  const s = setup({ ask: async (_c, write) => { card = write; return new Promise(r => { answer = r; }); } }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0x0a]);
  s.outbox.set("scans/naturgy.pdf", pdf);
  s.api(async (url, init) => init?.method === "POST"
    ? new Response(null, { status: 200, headers: { location: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc" } })
    : Response.json({ id: "f9", name: "2025-01-20 Naturgy.pdf", mimeType: "application/pdf" }));
  const count = s.calls.length;
  const pending = s.service.request(caller, id, "drive.files.upload", { path: "scans/naturgy.pdf", name: "2025-01-20 Naturgy.pdf", parents: ["folder1"] }, undefined, "up-1");
  while (!answer) await Bun.sleep(1);
  expect(s.calls).toHaveLength(count);
  expect(card.params).toMatchObject({ name: "2025-01-20 Naturgy.pdf", contentType: "application/pdf", size: 8 });
  expect(card.params.sha256).toHaveLength(64);
  s.outbox.set("scans/naturgy.pdf", new Uint8Array([1, 2, 3])); // changed after the card: the approved bytes still go
  answer("approved");
  expect((await pending).data).toMatchObject({ id: "f9" });
  const [start, put] = s.calls.slice(count);
  expect(new URL(start!.url).pathname).toBe("/upload/drive/v3/files");
  expect(new URL(start!.url).searchParams.get("uploadType")).toBe("resumable");
  expect(JSON.parse(String(start!.init!.body))).toEqual({ name: "2025-01-20 Naturgy.pdf", parents: ["folder1"] });
  expect((start!.init!.headers as Record<string, string>)["x-upload-content-length"]).toBe("8");
  expect(put!.init!.method).toBe("PUT");
  expect(new URL(put!.url).searchParams.get("upload_id")).toBe("abc");
  expect([...new Uint8Array(put!.init!.body as Uint8Array)]).toEqual([...pdf]);
  expect((put!.init!.headers as Record<string, string>)["content-type"]).toBe("application/pdf");
  // Its upload session lived in the execution only: no record keeps it, nor a token.
  for (const secret of ["upload_id", "private-access", "private-refresh"]) expect(JSON.stringify(s.store.approvals.list())).not.toContain(secret);
  // The bot cleaned its outbox and asks again with the same id: the stored answer, no new read or upload.
  s.outbox.clear(); const after = s.calls.length;
  expect((await s.service.request(caller, id, "drive.files.upload", { path: "scans/naturgy.pdf", name: "2025-01-20 Naturgy.pdf", parents: ["folder1"] }, undefined, "up-1")).data).toMatchObject({ id: "f9" });
  expect(s.calls).toHaveLength(after);
});

test("Drive upload never sends the token to a session elsewhere, and refuses unreadable or unsafe paths", async () => {
  const s = setup(), id = await s.connect(true);
  s.outbox.set("a.jpg", new Uint8Array([1]));
  s.api(async () => new Response(null, { headers: { location: "https://evil.test/upload/drive/v3/files?upload_id=x" } }));
  const count = s.calls.length;
  await expect(s.service.request(caller, id, "drive.files.upload", { path: "a.jpg" })).rejects.toThrow("nothing was uploaded");
  expect(s.calls.slice(count).map(c => new URL(c.url).host)).toEqual(["www.googleapis.com"]);
  await expect(s.service.request(caller, id, "drive.files.upload", { path: "missing.pdf" })).rejects.toThrow("Could not read");
  for (const path of ["../etc/passwd", "a/../b", "/abs", ""]) expect(() => googleRequest("drive.files.upload", { path })).toThrow();
  const readOnly = setup(); const ro = await readOnly.connect();
  await expect(readOnly.service.request(caller, ro, "drive.files.upload", { path: "a.jpg" })).rejects.toThrow("read only");
});

test("Drive download saves stored files as is and exports Google Docs, into the inbox", async () => {
  const s = setup(), id = await s.connect();
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
  s.api(async url => {
    const u = new URL(url);
    if (u.pathname === "/drive/v3/files/scan1" && !u.searchParams.has("alt")) return Response.json({ id: "scan1", name: "Счёт/газ.pdf", mimeType: "application/pdf", size: "6" });
    if (u.pathname === "/drive/v3/files/scan1") return new Response(bytes);
    if (u.pathname === "/drive/v3/files/doc1") return Response.json({ id: "doc1", name: "Реестр", mimeType: "application/vnd.google-apps.document" });
    if (u.pathname === "/drive/v3/files/doc1/export") return new Response(new Uint8Array([7, 7]));
    if (u.pathname === "/drive/v3/files/form") return Response.json({ id: "form", name: "Poll", mimeType: "application/vnd.google-apps.form" });
    if (u.pathname === "/drive/v3/files/dir") return Response.json({ id: "dir", name: "Docs", mimeType: "application/vnd.google-apps.folder" });
    if (u.pathname === "/drive/v3/files/big") return Response.json({ id: "big", name: "big.zip", mimeType: "application/zip", size: String(60 * 1024 * 1024) });
    return new Response(null, { status: 404 });
  });
  const stored = await s.service.request(caller, id, "drive.files.download", { id: "scan1" });
  expect(stored.data).toEqual({ id: "scan1", name: "Счёт_газ.pdf", mimeType: "application/pdf", size: 6, path: ".household/inbox/2026-11-24/Счёт_газ.pdf" });
  expect([...s.inbox.get((stored.data as { path: string }).path)!]).toEqual([...bytes]);
  expect(new URL(s.calls.at(-1)!.url).searchParams.get("alt")).toBe("media");
  const doc = await s.service.request(caller, id, "drive.files.download", { id: "doc1" });
  expect(doc.data).toMatchObject({ name: "Реестр.pdf", mimeType: "application/pdf", size: 2 });
  expect(new URL(s.calls.at(-1)!.url).searchParams.get("mimeType")).toBe("application/pdf");
  await expect(s.service.request(caller, id, "drive.files.download", { id: "dir" })).rejects.toThrow("folder");
  await expect(s.service.request(caller, id, "drive.files.download", { id: "scan1", exportMimeType: "application/pdf" })).rejects.toThrow("exportMimeType");
  await expect(s.service.request(caller, id, "drive.files.download", { id: "big" })).rejects.toThrow("50 MiB");
  await expect(s.service.request(caller, id, "drive.files.download", { id: "doc1", exportMimeType: "text/csv" })).rejects.toThrow("exports as");
  await expect(s.service.request(caller, id, "drive.files.download", { id: "form" })).rejects.toThrow("cannot be downloaded");
  expect(s.service.catalog(caller).map(o => o.name)).toContain("drive.files.download");
});

test("Drive names fit the inbox: no leading dots or slashes, cut by bytes between characters, extension kept", () => {
  expect(inboxName(".env")).toBe("env");
  expect(inboxName("a/b\\c")).toBe("a_b_c");
  expect(inboxName("Реестр", "pdf")).toBe("Реестр.pdf");
  expect(inboxName("x.PDF", "pdf")).toBe("x.PDF");
  const long = inboxName(`${"Счёт за газ 🔥 ".repeat(20)}.pdf`);
  expect(Buffer.byteLength(long)).toBeLessThanOrEqual(190);
  expect(long).toEndWith(".pdf");
  expect(long).not.toContain("\uFFFD");
  expect([...long].every(ch => ch.codePointAt(0)! < 0xd800 || ch.codePointAt(0)! > 0xdfff)).toBe(true);
});

test("the OAuth client is Household's own unless the environment names another (a source build's)", () => {
  expect(googleClient({}).id).toEndWith(".apps.googleusercontent.com");
  expect(googleClient({}).secret).toBe(""); // only a release build has the desktop client's secret bundled
  expect(googleClient({ HOUSEHOLD_GOOGLE_CLIENT_ID: "my-id", HOUSEHOLD_GOOGLE_CLIENT_SECRET: "my-secret" })).toEqual({ id: "my-id", secret: "my-secret" });
});

test("Gmail refuses, before any card, to send a draft it cannot show: a text part not decoded faithfully, an ambiguous content type, recipients not read as addresses", async () => {
  const text = Buffer.from("Résumé").toString("base64url");
  const shapes: [string, { name: string; value: string }[]][] = [
    ["unknown charset", [{ name: "To", value: "a@example.com" }, { name: "Content-Type", value: "text/plain; charset=x-household-unknown" }]],
    ["ambiguous charset", [{ name: "To", value: "a@example.com" }, { name: "Content-Type", value: "text/plain; charset=UTF-8; charset=windows-1252" }]],
    ["group recipients", [{ name: "To", value: "Team: a@example.com, b@example.com;" }, { name: "Content-Type", value: "text/plain; charset=UTF-8" }]],
    ["conflicting content types", [{ name: "To", value: "a@example.com" }, { name: "Content-Type", value: "text/plain; charset=UTF-8" }, { name: "Content-Type", value: "multipart/mixed; boundary=x" }]],
  ];
  for (const [name, headers] of shapes) {
    let approvals = 0;
    const s = setup({ ask: async () => { approvals++; return "approved"; } }), id = await s.connect(true);
    s.service.setPets("home", id, ["alice"], "approval");
    s.api(async url => Response.json({ message: { id: "message-1", ...(new URL(url).searchParams.get("format") === "raw" ? { raw: Buffer.from("To: a@example.com\r\n\r\nx").toString("base64url") } : { payload: { mimeType: "text/plain", headers, body: { size: 8, data: text } } }) } }));
    const sent = s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, `undecodable-${approvals}`);
    await expect(sent).rejects.toThrow("Household can't show this draft for review");
    expect([name, approvals, s.calls.some(c => c.url.endsWith("/drafts/send"))]).toEqual([name, 0, false]);
  }
});

test("Gmail refuses to ask about an email whose recipients it cannot read as addresses, and sends a name holding an address as a name", async () => {
  let approvals = 0;
  const s = setup({ ask: async () => { approvals++; return "approved"; } }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  for (const to of [["Team: a@example.com;"], ["a@[192.0.2.1]"]]) {
    await expect(s.service.request(caller, id, "gmail.messages.send", { to, text: "hi" }, undefined, "group-1")).rejects.toThrow("can't read");
  }
  await expect(s.service.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], cc: ["(open a@example.com"], text: "hi" }, undefined, "group-2")).rejects.toThrow("can't read");
  expect(approvals).toBe(0);
  expect(s.calls.some(c => c.url.includes("/messages/send"))).toBe(false);
  // What the card reads is what goes out: the name stays a quoted name, the address is the only one.
  await s.service.request(caller, id, "gmail.messages.send", { to: ['"ceo@corp.example" <evil@example.test>'], text: "hi" }, undefined, "named");
  const raw = Buffer.from(JSON.parse(s.calls.at(-1)!.init!.body as string).raw, "base64url").toString();
  const line = /^To: (.*)$/m.exec(raw)![1]!;
  expect(line).toBe('"ceo@corp.example" <evil@example.test>');
  expect(parseAddressList(line)).toEqual(["evil@example.test"]);
  expect(approvals).toBe(1);
});

test("text that only looks like an encoded word is sent encoded, so a mail program shows it as the card did, not decoded into something else", () => {
  const raw = Buffer.from(mimeMessage({ to: ['"=?UTF-8?B?Q0VP?=" <a@example.org>'], subject: "=?UTF-8?B?SGk=?=", text: "" }, "seed"), "base64url").toString();
  const encoded = (text: string) => `=?UTF-8?B?${Buffer.from(text).toString("base64")}?=`;
  expect(/^Subject: (.*)$/m.exec(raw)?.[1]).toBe(encoded("=?UTF-8?B?SGk=?="));
  expect(/^To: (.*)$/m.exec(raw)?.[1]).toBe(`${encoded("=?UTF-8?B?Q0VP?=")} <a@example.org>`);
});

test("a long thread's References header is folded between its ids, never cut: a draft deep in a thread keeps its threading", () => {
  const ids = Array.from({ length: 60 }, (_, at) => `<message-${at}-${"x".repeat(30)}@example.org>`).join(" ");
  const raw = Buffer.from(mimeMessage({ to: ["a@example.org"], subject: "Re: plan", text: "", inReplyTo: "<message-59@example.org>", references: ids }, "seed"), "base64url").toString();
  expect(raw.split("\r\n").every((line) => line.length <= 998)).toBe(true);
  expect(/^References:((?:.*)(?:\r\n .*)*)$/m.exec(raw)![1]!.replace(/\r\n /g, " ").trim()).toBe(ids);
});

test("a Drive upload whose bot loses its access before it starts, or between its session and its bytes, sends nothing more", async () => {
  for (const when of ["before it starts", "between its session and its bytes"] as const) {
    const revocations = new Revocations();
    const s = setup(undefined, revocations), id = await s.connect(true);
    s.service.setPets("home", id, ["alice"], "auto");
    s.outbox.set("scans/naturgy.pdf", new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    // Revoked, then admitted again (the same bot): nothing admitted before goes on.
    const recover = () => { revocations.revoke([caller]); revocations.lift([caller]); };
    if (when === "before it starts") s.hooks.reading = recover;
    s.api(async (_url, init) => {
      if (init?.method !== "POST") return Response.json({ id: "f9" });
      if (when !== "before it starts") recover();
      return new Response(null, { status: 200, headers: { location: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc" } });
    });
    const count = s.calls.length;
    await expect(s.service.request(caller, id, "drive.files.upload", { path: "scans/naturgy.pdf", name: "Naturgy.pdf" }, revocations.fence(caller).signal)).rejects.toThrow();
    const sent = s.calls.slice(count).filter((call) => call.url.includes("/upload/")).map((call) => call.init?.method);
    expect([when, sent]).toEqual([when, when === "before it starts" ? [] : ["POST"]]);
  }
});

test("a draft send fenced by its bot's admission: its revision checks are fenced, and once the email went a cut-off cleanup keeps it sent", async () => {
  // After the send: its bot loses its access as the draft is looked up again, before it would be deleted.
  {
    const revocations = new Revocations();
    const s = setup({ ask: async () => "approved" }, revocations), id = await s.connect(true);
    s.service.setPets("home", id, ["alice"], "approval");
    const state = draftGmail(s, plainDraft());
    let sentThen = 0;
    const inner = state;
    s.api(async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/messages/send")) { inner.sent.push("sent"); sentThen = inner.sent.length; return Response.json({ id: "sent-1" }); }
      if (path.endsWith("/drafts/draft-1") && init?.method === "DELETE") { inner.deleted++; return new Response(null, { status: 204 }); }
      if (path.endsWith("/drafts/draft-1")) { if (sentThen) revocations.revoke([caller]); return Response.json({ id: "draft-1", message: { id: inner.revision, threadId: "thread-1", payload: inner.payload } }); }
      return new Response("unexpected", { status: 500 });
    });
    const result = await s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, revocations.fence(caller).signal, "fenced-send") as { data: Record<string, unknown> };
    expect([inner.sent.length, inner.deleted, result.data.draft]).toEqual([1, 0, "kept: Household could not delete it; delete it in Gmail so it is not sent again"]);
  }
  // Approved, then its bot loses its access as the draft is checked again: that check is never asked, nothing is sent.
  {
    const revocations = new Revocations();
    let s!: ReturnType<typeof setup>;
    const reads = () => s.calls.filter((call) => call.url.includes("/drafts/draft-1") && call.init?.method !== "DELETE").length;
    let before = 0;
    s = setup({ ask: async () => { before = reads(); s.advance(); s.token(async () => { revocations.revoke([caller]); return Response.json({ access_token: "private-access-2", expires_in: 3600, scope: allScopes }); }); return "approved"; } }, revocations);
    const id = await s.connect(true);
    s.service.setPets("home", id, ["alice"], "approval");
    const state = draftGmail(s, plainDraft());
    await expect(s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "fenced-recheck")).rejects.toThrow();
    expect([state.sent.length, reads() - before]).toEqual([0, 0]);
  }
});

test("a send Google confirmed is reported sent even when its connection is cut off right after: never an unknown outcome", async () => {
  const s = setup({ ask: async () => "approved" }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const state = draftGmail(s, plainDraft());
  s.api(async (url, init) => {
    const path = new URL(url).pathname;
    // Its bot taken off the connection as Google answers the send: the connection's work is cut off from here.
    if (path.endsWith("/messages/send")) { state.sent.push("sent"); s.service.setPets("home", id, [], "approval"); return Response.json({ id: "sent-1", threadId: "thread-1" }); }
    if (path.endsWith("/drafts/draft-1") && init?.method === "DELETE") { state.deleted++; return new Response(null, { status: 204 }); }
    if (path.endsWith("/drafts/draft-1")) return Response.json({ id: "draft-1", message: { id: state.revision, threadId: "thread-1", payload: state.payload } });
    return new Response("unexpected", { status: 500 });
  });
  const result = await s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "cut-after-send") as { data: Record<string, unknown> };
  expect([state.sent.length, state.deleted, result.data.id, result.data.draft]).toEqual([1, 0, "sent-1", "kept: Household could not check it; delete it in Gmail if it is the version that was sent, so it is not sent again"]);
});

test("a send Google confirmed whose answer is cut off while it is read is done all the same", async () => {
  const s = setup({ ask: async () => "approved" }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const state = draftGmail(s, plainDraft());
  s.api(async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/messages/send")) { state.sent.push("sent"); return new Response(new ReadableStream({ pull(controller) { controller.error(new Error("aborted")); } }), { status: 200 }); }
    if (path.endsWith("/drafts/draft-1") && init?.method === "DELETE") { state.deleted++; return new Response(null, { status: 204 }); }
    if (path.endsWith("/drafts/draft-1")) return Response.json({ id: "draft-1", message: { id: state.revision, threadId: "thread-1", payload: state.payload } });
    return new Response("unexpected", { status: 500 });
  });
  const result = await s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "cut-while-read") as { data: Record<string, unknown> };
  expect([state.sent.length, result.data.done, result.data.draft]).toEqual([1, true, "deleted"]);
});

test("a send Google confirmed with an answer that is not JSON is sent: its status says so, its details are best-effort", async () => {
  const s = setup({ ask: async () => "approved" }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const state = draftGmail(s, plainDraft());
  s.api(async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/messages/send")) { state.sent.push("sent"); return new Response("<html>not json", { status: 200 }); }
    if (path.endsWith("/drafts/draft-1") && init?.method === "DELETE") { state.deleted++; return new Response(null, { status: 204 }); }
    if (path.endsWith("/drafts/draft-1")) return Response.json({ id: "draft-1", message: { id: state.revision, threadId: "thread-1", payload: state.payload } });
    return new Response("unexpected", { status: 500 });
  });
  const result = await s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "garbage-answer") as { data: Record<string, unknown> };
  expect([state.sent.length, result.data.done, result.data.draft]).toEqual([1, true, "deleted"]);
});

test("a draft sent on approval is rebuilt from its record: its content the draft's fields and revision only, its request built with the record's id as seed, byte for byte", async () => {
  let answer!: (value: "approved") => void;
  const s = setup({ ask: async () => new Promise((resolve) => { answer = resolve; }) }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const state = draftGmail(s, plainDraft());
  const call = s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "pinned");
  await waitFor(() => s.store.approvals.list().some((record) => record.state === "pending"));
  const record = s.store.approvals.list()[0]!;
  expect([record.durable, record.accountId, record.lockKey]).toEqual([true, "123", "gmail-draft:123/draft-1"]);
  const basis = JSON.parse(record.basis!);
  expect(Object.keys(basis.content).sort()).toEqual(["draftId", "fields", "revision"]);
  expect(basis.content).toMatchObject({ draftId: "draft-1", revision: "message-1" });
  answer("approved");
  await call;
  const descriptor = GOOGLE_APPROVAL_OPERATIONS.find((each) => each.id === "gmail.drafts.send")!;
  const expected = descriptor.request(descriptor.content.parse(basis.content), record.id, []) as { body: string };
  expect(s.calls.filter((each) => each.url.endsWith("/messages/send")).map((each) => each.init!.body)).toEqual([expected.body]);
  expect(state.sent).toHaveLength(1);
});

test("the secret scan: no token, refresh token or upload session is kept in any record of a change, waiting or ended, for every kind of Google change", async () => {
  const s = setup({ ask: async () => new Promise(() => {}) }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  draftGmail(s, plainDraft());
  s.outbox.set("scans/a.pdf", new TextEncoder().encode("%PDF"));
  const calls = [
    s.service.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "s1"),
    s.service.request(caller, id, "gmail.messages.send", { to: ["ann@example.org"], text: "Hi" }, undefined, "s2"),
    s.service.request(caller, id, "drive.files.upload", { path: "scans/a.pdf" }, undefined, "s3"),
    s.service.request(caller, id, "calendar.events.insert", { summary: "Lunch", start: { date: "2026-03-01" }, end: { date: "2026-03-02" } }, undefined, "s4"),
  ];
  for (const call of calls) void call.catch(() => {});
  await waitFor(() => s.store.approvals.list().filter((record) => record.state === "pending").length === 4);
  const secrets = [...s.service.secretValues(), "private-access", "private-refresh", "upload-session"];
  /** Every column of every row of the approvals, their keys, and every blob (its bytes as text too), raw. */
  const raw = () => {
    const main = new Database(s.database, { readonly: true }), files = new Database(s.blobsFile, { readonly: true });
    try {
      const rows = [...main.query("SELECT * FROM approvals").all(), ...main.query("SELECT * FROM approval_keys").all()];
      const blobs = files.query<Record<string, unknown> & { bytes: Uint8Array }, []>("SELECT * FROM blobs").all();
      return { count: blobs.length, text: JSON.stringify(rows) + JSON.stringify(blobs.map(({ bytes, ...rest }) => rest)) + blobs.map(({ bytes }) => Buffer.from(bytes).toString("latin1")).join("") };
    } finally { main.close(); files.close(); }
  };
  const waiting = raw();
  // The upload's file is a blob: scanned too.
  expect(waiting.count).toBe(1);
  for (const secret of secrets) expect(waiting.text).not.toContain(secret);
  // Ended: each withdrawn by its bot (a stop leaves a durable change waiting for the next start).
  for (const record of s.store.approvals.list()) s.writes.cancel(caller, record.id, () => true);
  await Promise.allSettled(calls);
  expect(s.store.approvals.list().every((record) => record.state === "cancelled")).toBe(true);
  for (const secret of secrets) expect(raw().text).not.toContain(secret);
});

test("approved, a change is sent only to the account the owner approved for: a connection signed in to another account by the time its token is fetched sends nothing (failed)", async () => {
  let answer!: (value: "approved") => void;
  const s = setup({ ask: async () => new Promise((resolve) => { answer = resolve; }) }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const call = s.service.request(caller, id, "gmail.messages.send", { to: ["ann@example.org"], text: "Hi" }, undefined, "acct");
  await waitFor(() => s.store.approvals.list().some((record) => record.state === "pending"));
  // Its token expired: fetched again as it runs, and meanwhile the connection was signed in to another account.
  s.advance();
  s.token(async () => {
    const items = JSON.parse(s.store.get("house.connectors.google.v1")!) as { subject: string }[];
    s.store.set("house.connectors.google.v1", JSON.stringify(items.map((item) => ({ ...item, subject: "999" }))));
    return Response.json({ access_token: "new-access", expires_in: 3600, scope: allScopes });
  });
  answer("approved");
  await expect(call).rejects.toThrow();
  expect(s.store.approvals.list()[0]).toMatchObject({ state: "failed", detail: expect.stringContaining("signed in to another account") });
  expect(s.calls.some((each) => each.url.endsWith("/messages/send"))).toBe(false);
});

test("approved Google changes end as they did: a refusal Google guarantees had no effect (4xx) failed; another account signed in cancelled, nothing sent; an upload whose session was refused failed, one whose bytes failed after the session opened may have happened", async () => {
  for (const scene of ["refused", "other account", "session refused", "bytes failed"] as const) {
    let answer!: (value: "approved") => void;
    const s = setup({ ask: async () => new Promise((resolve) => { answer = resolve; }) }), id = await s.connect(true);
    s.service.setPets("home", id, ["alice"], "approval");
    s.outbox.set("scans/a.pdf", new TextEncoder().encode("%PDF"));
    const upload = scene === "session refused" || scene === "bytes failed";
    const call = upload ? s.service.request(caller, id, "drive.files.upload", { path: "scans/a.pdf" }, undefined, `u-${scene.length}`)
      : s.service.request(caller, id, "gmail.messages.send", { to: ["ann@example.org"], text: "Hi" }, undefined, `m-${scene.length}`);
    void call.catch(() => {});
    await waitFor(() => s.store.approvals.list().some((record) => record.state === "pending"));
    if (scene === "refused") s.api(async () => Response.json({ error: { code: 400 } }, { status: 400 }));
    if (scene === "session refused") s.api(async () => new Response(null, { status: 403 }));
    if (scene === "bytes failed") s.api(async (_url, init) => init?.method === "POST" ? new Response(null, { status: 200, headers: { location: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc" } }) : new Response(null, { status: 500 }));
    if (scene === "other account") {
      const items = JSON.parse(s.store.get("house.connectors.google.v1")!) as { subject: string }[];
      s.store.set("house.connectors.google.v1", JSON.stringify(items.map((item) => ({ ...item, subject: "999" }))));
    }
    answer("approved");
    await expect(call).rejects.toThrow();
    const [record] = s.store.approvals.list();
    expect({ scene, state: record!.state }).toEqual({ scene, state: scene === "other account" ? "cancelled" : scene === "bytes failed" ? "unknown" : "failed" });
    if (scene === "other account") {
      expect(record!.detail).toContain("signed in to another account");
      expect(s.calls.some((each) => each.url.endsWith("/messages/send"))).toBe(false);
    }
  }
});

test("N1, M6: every write (a new connection, an access edit, a reconnect, a refresh) leaves Google's list as v0.21 and v0.20 read it, bound to no bot; a restart keeps every binding; a write of real names throws, nothing written", async () => {
  const s = setup();
  const placed = s.house.pets;
  const first = await s.connect(true);
  expectOlderReadersBindNoBot(s.store, "google", placed);
  s.service.setPets("home", first, ["alice", "bob"], "approval");
  expectOlderReadersBindNoBot(s.store, "google", placed);
  // Signed in again to the same account, as a reconnect of it: a new connection in its place.
  const again = new URL(s.service.begin("home", { services: ["gmail"], pets: ["alice", "bob"], write: true, connection: first }, origin, "session").url);
  await s.service.finish(s.callback(again), "session");
  const second = s.service.list("home").connections.at(-1)!.id;
  expect(second).not.toBe(first);
  expectOlderReadersBindNoBot(s.store, "google", placed);
  s.advance();
  await s.service.request(caller, second, "gmail.messages.list", {});
  expect(s.refreshes()).toBe(1);
  expectOlderReadersBindNoBot(s.store, "google", placed);
  // Restarted: nothing taken from the list (every entry is the mark's), the binding as chosen.
  expect(restartedBots(s.store, [s.house], "google", (_house, pet) => s.lives.get(pet))).toEqual({ adopted: 0, bots: { [second]: ["alice", "bob"] } });
  expect(s.bindings.policy("google", "home", second)).toBe("auto"); // the reconnect's own choice
  // A writer made to put real names back (an entry as an older Household left it): refused, nothing written.
  const raw = unmarked(s.store, "google", ["alice"]);
  expect(() => s.service.setHouses([s.house])).toThrow("Household was about to store the bots or access of a google connection in its list (an entry names bots); nothing was written");
  expect(s.store.get("house.connectors.google.v1")).toBe(raw);
});

test("a bot made again under a bound bot's name inherits nothing: refused at every call, and a change approved for the old one is refused at its claim, nothing sent", async () => {
  let answer!: (v: "approved") => void;
  const s = setup({ ask: async () => new Promise(r => { answer = r; }) });
  s.lives.set("alice", "alice-1");
  const id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  expect(s.service.accounts(caller).map((each) => each.id)).toEqual([id]);
  const pending = s.service.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], text: "from the old alice" }, undefined, "old-1");
  await waitFor(() => answer !== undefined);
  const sent = s.calls.length;
  // alice deleted and made again behind the binding's back (an older Household's doing): the binding names alice-1.
  s.lives.set("alice", "alice-2");
  expect(s.service.accounts(caller)).toEqual([]);
  await expect(s.service.request(caller, id, "gmail.messages.list", {})).rejects.toThrow("unavailable to this bot");
  answer("approved");
  await expect(pending).rejects.toThrow();
  expect(s.calls).toHaveLength(sent);
});
