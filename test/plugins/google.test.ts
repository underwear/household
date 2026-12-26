import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { connectorWriteCard, connectorWriteResult, type ConnectorWriteApproval } from "../../src/app/connector-writes";
import { Revocations, type CallerGate } from "../../src/app/revocations";
import { asSentence } from "../../src/core/approvals";
import { HouseholdError } from "../../src/core/errors";
import { pinOf } from "../../src/core/approval-records";
import { googleClient, boundedText } from "../../src/plugins/google/client.ts";
import { inboxName } from "../../src/plugins/google/connector.ts";
import { parseAddressList } from "../../src/plugins/google/mime.ts";
import { mimeMessage } from "../../src/plugins/google/operations.ts";
import { GOOGLE_SCOPES, GOOGLE_WRITE_SCOPES } from "../../src/plugins/google/services.ts";
import { waitFor } from "../helpers";
import { LEGACY_GRANTS } from "../../src/app/plugins";
import { join } from "node:path";
import { scanLine, scanPluginFolder } from "../../src/infra/plugin-sources";
import { expectOlderReadersBindNoBot, restartedBots, unmarked } from "../app/connector-list-fixtures";
import { ALL_SCOPES, GOOGLE, googleKit, HOME, type GoogleKit, type GoogleKitOptions, type Received } from "./google-kit";

/*
 * Google as a bundled plugin (P4.7): the suite of Google's connector from before it was a plugin, ported onto the plugin
 * in core's frame, with Google faked under `ctx.net` (test/plugins/google-kit.ts). What is Google's own is here: its
 * sign-in's provider steps and scopes, its reads (mail decoded, Drive files), its changes (a draft read into an email and
 * sent as one, uploads through a resumable session, the outcomes Google's answers mean), its tokens (refreshed once,
 * kept fail-closed in its list), and that nothing it keeps ever holds a token. The frame around it (bindings, the
 * pipeline, the cards, the pins) is core's, tested on its own (test/app/plugin-connectors.test.ts); what is checked of it
 * here is that Google, through it, does what it did.
 */

const caller = { house: "home", pet: "alice" };
const kits: GoogleKit[] = [];
afterEach(async () => { for (const kit of kits.splice(0)) await kit.stop(); await Bun.sleep(0); });
async function setup(approval?: ConnectorWriteApproval, gate?: CallerGate, options: GoogleKitOptions = {}) {
  const kit = await googleKit({ ...options, ...(approval ? { approval } : {}), ...(gate ? { gate } : {}) });
  kits.push(kit);
  return kit;
}
/** A Google API answer from a handler written as the old suite's (its request's URL and init). */
const sent = (call: Received | undefined) => JSON.parse(call!.text) as Record<string, unknown>;
const rawOf = (call: Received | undefined) => Buffer.from(sent(call).raw as string, "base64url").toString();
const accounts = (k: GoogleKit, who = caller) => k.tool(who, "accounts") as Promise<{ id: string; account: string; services: string[]; writable: string[]; access: string; needsReconnect?: true }[]>;

test("OAuth: PKCE, state and the loopback callback are Household's; the scopes are the services chosen, write scopes only for an access that changes things; another session and a replay are refused", async () => {
  const k = await setup();
  const start = await k.begin();
  expect(start.origin).toBe("https://accounts.google.com");
  expect(start.searchParams.get("code_challenge_method")).toBe("S256");
  expect(start.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:7777/api/connectors/google/callback");
  expect([start.searchParams.get("access_type"), start.searchParams.get("prompt"), start.searchParams.get("client_id")]).toEqual(["offline", "consent select_account", "client-id"]);
  expect(start.searchParams.get("scope")).toContain("drive.readonly");
  expect(start.searchParams.get("scope")).not.toContain("gmail.modify");
  expect((await k.callback(start, "code", "another-session"))!.status).toBe(400);
  expect((await k.callback(start))!.status).toBe(303);
  expect((await k.callback(start))!.status).toBe(400);
  const exchange = k.google.calls.find((c) => c.url === "https://oauth2.googleapis.com/token")!;
  const form = new URLSearchParams(exchange.text);
  expect(form.get("code_verifier")!.length).toBeGreaterThanOrEqual(43);
  expect([form.get("client_id"), form.get("client_secret"), form.get("redirect_uri"), form.get("grant_type")]).toEqual(["client-id", "client-secret-value", "http://127.0.0.1:7777/api/connectors/google/callback", "authorization_code"]);
  expect(JSON.stringify(k.frame.connectionsIn("google", "home"))).not.toContain("private-");
  // Ask me first and Full access ask for the write scopes too, beside the read ones; none chosen shares all three.
  const write = await k.begin("home", {}, ["alice"], "approval");
  expect(write.searchParams.get("scope")).toContain("gmail.modify");
  expect(write.searchParams.get("scope")).toContain("gmail.readonly");
  expect(write.searchParams.get("scope")).toContain("calendar.events.readonly");
  const gmailOnly = await k.begin("home", { services: ["gmail"] });
  expect(gmailOnly.searchParams.get("scope")).toBe(["openid", "email", ...GOOGLE_SCOPES.gmail].join(" "));
});

test("a copy without Household's Google client can't begin a sign-in, and says why in plain words", async () => {
  const k = await setup(undefined, undefined, { hostEnv: {} });
  await expect(k.begin()).rejects.toThrow("This copy of Household can't connect Google accounts: Google sign-in comes with the official releases");
  expect(k.google.calls).toEqual([]);
});

test("the OAuth client is Household's own unless the environment names another (a source build's)", () => {
  expect(googleClient({}).id).toEndWith(".apps.googleusercontent.com");
  expect(googleClient({}).secret).toBe(""); // only a release build has the desktop client's secret bundled
  expect(googleClient({ HOUSEHOLD_GOOGLE_CLIENT_ID: "my-id", HOUSEHOLD_GOOGLE_CLIENT_SECRET: "my-secret" })).toEqual({ id: "my-id", secret: "my-secret" });
});

test("approval enrollment requests write scopes, and the access chosen is the binding's", async () => {
  const k = await setup();
  const id = await k.connect("approval");
  expect(k.google.calls.find((c) => c.url === "https://oauth2.googleapis.com/token")).toBeDefined();
  expect(await accounts(k)).toEqual([{ id, account: "me@example.com", services: ["gmail", "drive", "calendar"], writable: ["gmail", "drive", "calendar"], access: "approval" }]);
});

test("partial consent exposes only fully granted services, and an unshared service is refused", async () => {
  const k = await setup();
  k.google.token = () => Response.json({ access_token: "private-access", refresh_token: "private-refresh", scope: GOOGLE_SCOPES.gmail.join(" ") });
  const id = await k.connect();
  expect(k.frame.connectionsIn("google", "home")[0]!.services).toEqual(["gmail"]);
  await expect(k.request(caller, id, "drive.files.list", {})).rejects.toThrow("does not share drive");
});

test("a write scope left unticked keeps its service readable, not writable", async () => {
  const k = await setup();
  k.google.token = () => Response.json({ access_token: "private-access", refresh_token: "private-refresh", scope: [...Object.values(GOOGLE_SCOPES).flat(), ...GOOGLE_WRITE_SCOPES.calendar].join(" ") });
  const id = await k.connect("auto");
  const c = k.frame.connectionsIn("google", "home")[0]!;
  expect([c.services, c.writable]).toEqual([["gmail", "drive", "calendar"], ["calendar"]]);
  await expect(k.request(caller, id, "drive.files.create", { name: "x" })).rejects.toThrow("drive can't be changed");
  k.google.api = () => Response.json({ id: "e1" });
  expect((await k.request(caller, id, "calendar.events.insert", { summary: "Lunch", start: { date: "2026-03-01" }, end: { date: "2026-03-02" } })).data).toEqual({ id: "e1" });
});

test("read only refuses every change, before anything is asked of Google; a connection without write scopes refuses them under any access", async () => {
  const k = await setup();
  const id = await k.connect("disabled");
  expect((await accounts(k))[0]!.writable).toEqual([]);
  const count = k.google.calls.length;
  await expect(k.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], subject: "hi", text: "x" })).rejects.toThrow("read only");
  k.share(id, ["alice"], "auto");
  await expect(k.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], subject: "hi", text: "x" })).rejects.toThrow("gmail can't be changed");
  expect(k.google.calls).toHaveLength(count);
});

test("isolates workspaces and bots; a sideworker uses its parent's current access, a scout never any", async () => {
  const k = await setup();
  const id = await k.connect();
  expect(await accounts(k)).toHaveLength(1);
  expect(await accounts(k, { ...caller, pet: "worker" })).toHaveLength(1);
  for (const denied of [{ ...caller, pet: "bob" }, { ...caller, house: "other" }]) {
    expect(await accounts(k, denied)).toEqual([]);
    await expect(k.request(denied, id, "gmail.messages.list", {})).rejects.toThrow("unavailable");
  }
  await expect(k.request({ ...caller, pet: "scout" }, id, "gmail.messages.list", {})).rejects.toThrow("Connectors aren't available to you");
  k.share(id, ["bob"]);
  expect(await accounts(k, { ...caller, pet: "worker" })).toEqual([]);
  expect(() => k.share(id, ["scout"])).toThrow("configured bots");
});

test("closed API registry rejects SSRF, traversal, arbitrary parameters, sharing, permanent deletes and excessive pages", () => {
  const { googleRequest } = GOOGLE;
  for (const name of ["https://evil.test", "__proto__", "drive.permissions.create", "drive.files.delete", "gmail.messages.delete"]) expect(() => googleRequest(name, {})).toThrow();
  for (const params of [{ id: ".." }, { id: "a/b" }, { id: "\\x" }, { id: "a", url: "https://evil.test" }]) expect(() => googleRequest("drive.files.get", params)).toThrow();
  expect(() => googleRequest("gmail.messages.list", { maxResults: 1000 })).toThrow();
  // What a bot got wrong reaches it (Household's own error): the operation's name, the parameters' problems.
  expect(() => googleRequest("gmail.messages.delete", {})).toThrow(HouseholdError);
  expect(() => googleRequest("gmail.messages.list", { maxResults: 1000 })).toThrow(HouseholdError);
  const { url } = googleRequest("calendar.events.list", { calendarId: "a@example.com", q: "a&access_token=evil" });
  expect(url.origin).toBe("https://www.googleapis.com");
  expect(url.searchParams.get("access_token")).toBeNull();
  expect(url.searchParams.get("maxResults")).toBe("20");
});

test("requests never accept a token or a destination of a bot's; Gmail text is decoded as untrusted data", async () => {
  const k = await setup();
  const id = await k.connect();
  k.google.api = () => Response.json({ payload: { mimeType: "text/plain", body: { data: Buffer.from("hello mail").toString("base64url") } } });
  expect(await k.request(caller, id, "gmail.messages.get", { id: "abc" })).toEqual({ trust: "external", data: { payload: { mimeType: "text/plain", body: { text: "hello mail" } } } });
  expect(k.google.calls.at(-1)!.headers).toEqual({ authorization: "Bearer private-access" });
  expect(k.google.calls.at(-1)!.url).toBe("https://www.googleapis.com/gmail/v1/users/me/messages/abc?format=full");
  await expect(k.request(caller, id, "gmail.messages.get", { id: "abc", url: "https://evil.test" })).rejects.toThrow("Invalid parameters");
});

test("refresh is single-flight and durable; after invalid_grant the account needs reconnecting, without Google's words", async () => {
  const k = await setup();
  const id = await k.connect();
  k.expire();
  await Promise.all([k.request(caller, id, "gmail.messages.list", {}), k.request(caller, id, "drive.files.list", {})]);
  expect(k.google.refreshes).toBe(1);
  expect(k.stored()[0]!.expiresAt as number).toBeGreaterThan(Date.now());
  k.expire();
  k.google.token = () => Response.json({ error: "invalid_grant", error_description: "private-refresh" }, { status: 400 });
  await expect(k.request(caller, id, "gmail.messages.list", {})).rejects.toThrow("revoked");
  expect(k.frame.connectionsIn("google", "home")[0]!.needsReconnect).toBe(true);
  await expect(k.request(caller, id, "gmail.messages.list", {})).rejects.toThrow("Reconnect this Google account");
});

test("too-large answers are cut off while streaming; Google's error details stay private", async () => {
  await expect(boundedText(new Response("x".repeat(500)), 100)).rejects.toThrow("too large");
  const k = await setup();
  const id = await k.connect();
  k.google.api = () => Response.json({ error: "private-access" }, { status: 403 });
  const error = await k.request(caller, id, "gmail.messages.list", {}).catch((e: Error) => e);
  expect(String(error)).toContain("Google returned 403");
  expect(String(error)).not.toContain("private-access");
  k.google.api = () => new Response("x".repeat(300 * 1024));
  await expect(k.request(caller, id, "drive.files.export", { id: "f1" })).rejects.toThrow("Google response too large");
});

test("disconnect cuts off a read under way, and a refresh can't bring its tokens back", async () => {
  const k = await setup();
  const id = await k.connect();
  let resolve!: (response: Response) => void;
  k.google.api = () => new Promise((r) => { resolve = r; });
  const reading = k.request(caller, id, "gmail.messages.list", {});
  await waitFor(() => resolve !== undefined);
  expect((await k.disconnect(id))!.status).toBe(200);
  resolve(Response.json({ messages: ["private"] }));
  await expect(reading).rejects.toThrow();
  expect(k.frame.connectionsIn("google", "home")).toEqual([]);
  expect(k.store.get("house.connectors.google.v1")).not.toContain("private-refresh");
});

test("a removed workspace's accounts are forgotten (their tokens gone); a sign-in under way in it ends", async () => {
  const k = await setup();
  const id = await k.connect();
  const pending = await k.begin();
  k.place([{ ...HOME, name: "other" }]);
  await waitFor(() => k.stored().length === 0);
  expect((await k.callback(pending))!.status).toBe(400);
  await expect(k.request(caller, id, "gmail.messages.list", {})).rejects.toThrow();
});

test("its tools: Household's three, in Household's words with Google's notes; operations say which ones change the account", async () => {
  const k = await setup();
  await k.connect();
  const tools = k.frame.tools("google");
  expect(tools.map((t) => t.name)).toEqual(["household_connectors_google_accounts", "household_connectors_google_operations", "household_connectors_google_request"]);
  expect(tools.every((t) => t.available!({ ...caller, pet: "scout" }) === false)).toBe(true);
  for (const tool of tools) expect(tool.description).toContain("About Google: Gmail, Drive and Calendar.");
  const catalog = await k.tool(caller, "operations") as { id: string; write?: true; service?: string; files?: string }[];
  expect(catalog.map((each) => each.id)).toEqual(Object.keys(GOOGLE.GOOGLE_OPERATIONS));
  expect(catalog.find((each) => each.id === "drive.files.upload")).toMatchObject({ write: true, service: "drive", files: "upload" });
  expect(catalog.find((each) => each.id === "calendar.events.list")!.write).toBeUndefined();
  expect(JSON.stringify(await k.tool(caller, "accounts"))).not.toContain("private-");
});

test("admin routes return no tokens; the callback is one-shot, and safe on failure", async () => {
  const k = await setup();
  const start = await k.begin();
  const result = await k.callback(start);
  expect(result!.status).toBe(303);
  expect(result!.headers.get("location")).toBe("/houses/home/connectors?connected=google");
  const replay = await k.callback(start);
  expect(replay!.status).toBe(400);
  expect(await replay!.text()).not.toContain("private-");
  expect(await (await k.frame.routes(new Request("http://127.0.0.1:7777/api/houses/home/connectors/google")))!.text()).not.toContain("private-");
});

test("multiple Google accounts coexist; connecting one again and disconnecting it leaves the others unchanged", async () => {
  const k = await setup();
  const first = await k.connect();
  k.google.subject = "456"; k.google.email = "work@example.com";
  const second = await k.connect();
  k.share(second, ["bob"]);
  k.google.subject = "123"; k.google.email = "me@example.com";
  const again = await k.connect();
  const listed = k.frame.connectionsIn("google", "home");
  expect(listed.map((c) => [c.account, c.bots])).toEqual([["work@example.com", ["bob"]], ["me@example.com", ["alice"]]]);
  expect(again).not.toBe(first);
  await k.disconnect(again);
  expect(k.frame.connectionsIn("google", "home").map((c) => c.id)).toEqual([second]);
});

test("Reconnect keeps a bound bot that is held back now; a new connection still can't bind one", async () => {
  const k = await setup();
  const id = await k.connect();
  k.place([{ ...HOME, pets: HOME.pets.filter((p) => p.name !== "alice" && p.name !== "worker") }, { ...HOME, name: "other" }]);
  await expect(k.begin("home", undefined, ["alice"])).rejects.toThrow("Select configured bots");
  await expect(k.begin("home", undefined, ["alice"], "disabled", "no-such-connection")).rejects.toThrow("Connection not found");
  await expect(k.begin("other", undefined, ["alice"], "disabled", id)).rejects.toThrow("Connection not found");
  const start = await k.begin("home", { services: ["gmail"] }, ["alice", "bob"], "disabled", id);
  expect((await k.callback(start))!.status).toBe(303);
  expect(k.frame.connectionsIn("google", "home").map((c) => c.bots)).toEqual([["alice", "bob"]]);
});

test("Reconnect signed in to another account is a new connection: nothing of the one reconnected carries over", async () => {
  const k = await setup();
  const id = await k.connect();
  k.place([{ ...HOME, pets: HOME.pets.filter((p) => p.name !== "alice" && p.name !== "worker") }, { ...HOME, name: "other" }]);
  const before = k.frame.connectionsIn("google", "home");
  k.google.subject = "456"; k.google.email = "other@example.com";
  const start = await k.begin("home", { services: ["gmail"] }, ["alice", "bob"], "disabled", id);
  expect((await k.callback(start))!.status).toBe(303);
  const after = k.frame.connectionsIn("google", "home");
  expect(after.map((c) => [c.account, c.bots])).toEqual([["me@example.com", ["alice"]], ["other@example.com", ["bob"]]]);
  expect(after[0]).toEqual(before[0]!);
});

test("a sign-in under way binds no bot deleted meanwhile, nor one made again under its name", async () => {
  const k = await setup();
  k.lives.set("alice", "alice-1"); k.lives.set("bob", "bob-1");
  const start = await k.begin("home", { services: ["gmail"] }, ["alice", "bob"]);
  k.connector().forgetBot("home", "alice"); k.lives.set("alice", "alice-2");
  k.lives.set("bob", "bob-2");
  expect((await k.callback(start))!.status).toBe(303);
  expect(k.frame.connectionsIn("google", "home")[0]!.bots).toEqual([]);
  expect(await accounts(k)).toEqual([]);
});

test("Drive download saves stored files as is and exports Google Docs, into the inbox (Household names the file)", async () => {
  const k = await setup();
  const id = await k.connect();
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
  k.google.api = (request) => {
    const u = new URL(request.url);
    if (u.pathname === "/drive/v3/files/scan1" && !u.searchParams.has("alt")) return Response.json({ id: "scan1", name: "Счёт/газ.pdf", mimeType: "application/pdf", size: "6" });
    if (u.pathname === "/drive/v3/files/scan1") return new Response(bytes);
    if (u.pathname === "/drive/v3/files/doc1") return Response.json({ id: "doc1", name: "Реестр", mimeType: "application/vnd.google-apps.document" });
    if (u.pathname === "/drive/v3/files/doc1/export") return new Response(new Uint8Array([7, 7]));
    if (u.pathname === "/drive/v3/files/form") return Response.json({ id: "form", name: "Poll", mimeType: "application/vnd.google-apps.form" });
    if (u.pathname === "/drive/v3/files/dir") return Response.json({ id: "dir", name: "Docs", mimeType: "application/vnd.google-apps.folder" });
    if (u.pathname === "/drive/v3/files/big") return Response.json({ id: "big", name: "big.zip", mimeType: "application/zip", size: String(60 * 1024 * 1024) });
    return new Response(null, { status: 404 });
  };
  const stored = await k.request(caller, id, "drive.files.download", { id: "scan1" });
  expect(stored.data).toEqual({ id: "scan1", name: "Счёт_газ.pdf", mimeType: "application/pdf", size: 6, path: ".household/inbox/2026-11-24/Счёт_газ.pdf" });
  expect([...k.inbox.get(stored.data.path as string)!]).toEqual([...bytes]);
  expect(new URL(k.google.calls.at(-1)!.url).searchParams.get("alt")).toBe("media");
  const doc = await k.request(caller, id, "drive.files.download", { id: "doc1" });
  expect(doc.data).toMatchObject({ name: "Реестр.pdf", mimeType: "application/pdf", size: 2 });
  expect(new URL(k.google.calls.at(-1)!.url).searchParams.get("mimeType")).toBe("application/pdf");
  await expect(k.request(caller, id, "drive.files.download", { id: "dir" })).rejects.toThrow("folder");
  await expect(k.request(caller, id, "drive.files.download", { id: "scan1", exportMimeType: "application/pdf" })).rejects.toThrow("exportMimeType");
  await expect(k.request(caller, id, "drive.files.download", { id: "big" })).rejects.toThrow("50 MiB");
  await expect(k.request(caller, id, "drive.files.download", { id: "doc1", exportMimeType: "text/csv" })).rejects.toThrow("exports as");
  await expect(k.request(caller, id, "drive.files.download", { id: "form" })).rejects.toThrow("cannot be downloaded");
});

test("Drive names keep an export's extension, once; Household makes them storable", () => {
  expect(inboxName("Реестр", "pdf")).toBe("Реестр.pdf");
  expect(inboxName("x.PDF", "pdf")).toBe("x.PDF");
  expect(inboxName("  ")).toBe("drive-file");
  expect(inboxName(".env")).toBe(".env"); // Household's inbox names it (`storableName`): "env"
});

// ---- changes ---------------------------------------------------------------------------------------------------------

/** A Gmail draft the owner can edit or delete meanwhile: each edit is a new revision (message id). */
function draftGmail(k: GoogleKit, payload: object) {
  const state = { revision: "message-1", gone: false, payload, sent: [] as string[], deleted: 0 };
  k.google.api = (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/drafts/draft-1") && request.method === "DELETE") { state.deleted++; state.gone = true; return new Response(null, { status: 204 }); }
    if (path.endsWith("/drafts/draft-1")) return state.gone ? Response.json({ error: { code: 404 } }, { status: 404 }) : Response.json({ id: "draft-1", message: { id: state.revision, threadId: "thread-1", payload: state.payload } });
    if (path.endsWith("/messages/send")) { state.sent.push(Buffer.from(sent(request).raw as string, "base64url").toString()); return Response.json({ id: `sent-${state.sent.length}` }); }
    return new Response("unexpected", { status: 500 });
  };
  return state;
}
const plainDraft = (from = "me@example.com") => ({ mimeType: "text/plain", headers: [{ name: "From", value: from }, { name: "To", value: "ann@example.org" }, { name: "Subject", value: "Plan" }], body: { data: Buffer.from("The plan").toString("base64url") } });
const pendingRecords = (k: GoogleKit) => k.store.approvals.list().filter((record) => record.state === "pending");

test("Google modes gate writes, keep reads immediate, and cannot add OAuth grants", async () => {
  let answer!: (v: "approved") => void, cards = 0;
  const k = await setup({ ask: async () => { cards++; return new Promise((r) => { answer = r; }); } });
  const id = await k.connect("auto");
  k.share(id, ["alice"], "approval");
  const count = k.google.calls.length;
  const pending = k.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], text: "original" }, undefined, "send-1");
  await waitFor(() => cards === 1);
  expect(k.google.calls).toHaveLength(count);
  await k.request(caller, id, "gmail.messages.list", {});
  expect(k.google.calls).toHaveLength(count + 1);
  answer("approved"); await pending;
  expect(k.google.calls).toHaveLength(count + 2);
  await k.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], text: "original" }, undefined, "send-1");
  expect(k.google.calls).toHaveLength(count + 2);
  k.share(id, ["alice"], "disabled");
  expect((await accounts(k))[0]!.writable).toEqual([]);
  await expect(k.request(caller, id, "drive.files.trash", { id: "file" })).rejects.toThrow();
  k.share(id, ["alice"], "auto");
  await k.request(caller, id, "drive.files.trash", { id: "file" }); expect(cards).toBe(1);
  const readOnly = await k.connect("disabled"); k.share(readOnly, ["alice"], "approval");
  await expect(k.request(caller, readOnly, "drive.files.trash", { id: "file" }, undefined, "no-scope")).rejects.toThrow();
});

test("an approval uses tokens refreshed by a read while its card waited", async () => {
  let answer!: (v: "approved") => void;
  const k = await setup({ ask: async () => new Promise((r) => { answer = r; }) });
  const id = await k.connect("approval");
  const refreshed: string[] = [];
  const pending = k.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], text: "hello" }, undefined, "rotate");
  await waitFor(() => answer !== undefined);
  k.expire();
  k.google.token = (request) => {
    refreshed.push(new URLSearchParams(request.text).get("refresh_token")!);
    return refreshed.length === 1 ? Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600, scope: ALL_SCOPES }) : Response.json({ error: "invalid_grant" }, { status: 400 });
  };
  await k.request(caller, id, "gmail.messages.list", {});
  answer("approved"); await pending;
  expect(refreshed).toEqual(["private-refresh"]);
  expect(k.google.calls.at(-1)!.headers.authorization).toBe("Bearer rotated-access");
  expect(k.stored()[0]).toMatchObject({ accessToken: "rotated-access", refreshToken: "rotated-refresh", needsReconnect: false });
});

test("a waiting change is withdrawn when the sideworker that asked loses its parent's access; nothing is sent", async () => {
  let answer!: (v: "approved") => void;
  const k = await setup({ ask: async () => new Promise((r) => { answer = r; }) });
  const id = await k.connect("approval");
  const count = k.google.calls.length, worker = { ...caller, pet: "worker" };
  const pending = k.request(worker, id, "drive.files.trash", { id: "file" }, undefined, "revoke-1");
  await waitFor(() => answer !== undefined);
  k.place([{ ...HOME, pets: HOME.pets.map((p) => (p.name === "worker" ? { ...p, enabled: false } : p)) }, { ...HOME, name: "other" }]);
  await expect(pending).rejects.toThrow();
  answer("approved");
  await Bun.sleep(10);
  expect(k.google.calls).toHaveLength(count);
});

test("D-44: Gmail sends an approved draft as a new email composed from exactly what its card showed, in its thread, then deletes the draft; an encoded-word To reaches only the address shown", async () => {
  let card = "", shown: Record<string, unknown> = {};
  const k = await setup({ ask: async (_caller, view) => { card = connectorWriteCard(view, Date.now()).text; shown = view.params as Record<string, unknown>; return "approved"; } });
  const id = await k.connect("approval");
  const b64 = (text: string | Uint8Array) => Buffer.from(text).toString("base64url");
  const pdf = Buffer.from("%PDF-1.4 bytes");
  // Gmail's full format, its headers decoded: the comment hides two addresses a raw re-parse could have delivered to.
  const payload = { mimeType: "multipart/mixed", headers: [{ name: "From", value: "me@example.com" }, { name: "To", value: "é ( <ceo@corp.example>, real@victim.example, é ) <dummy@d.example>" }, { name: "Subject", value: "Résumé" }, { name: "In-Reply-To", value: "<orig@example.org>" }, { name: "References", value: "<root@example.org> <orig@example.org>" }, { name: "Content-Type", value: "multipart/mixed; boundary=outer" }],
    parts: [{ mimeType: "multipart/alternative", headers: [{ name: "Content-Type", value: "multipart/alternative; boundary=inner" }], parts: [{ mimeType: "text/plain", body: { data: b64("See the CV") } }, { mimeType: "text/html", body: { data: b64("<p>See the CV</p>") } }] },
      { mimeType: "application/pdf", filename: "cv.pdf", headers: [{ name: "Content-Disposition", value: "attachment; filename=\"cv.pdf\"" }], body: { size: pdf.length, attachmentId: "att-1" } }] };
  k.google.api = (request) => {
    const url = new URL(request.url), path = url.pathname;
    if (path.endsWith("/drafts/draft-1") && request.method === "DELETE") return new Response(null, { status: 204 });
    if (path.endsWith("/drafts/draft-1") && url.searchParams.get("format") === "raw") return Response.json({ id: "draft-1", message: { id: "message-1", threadId: "thread-1", raw: b64("To: =?UTF-8?Q?=C3=A9_(?= <ceo@corp.example>, real@victim.example, =?UTF-8?Q?=C3=A9_)?= <dummy@d.example>\r\nSubject: x\r\n\r\nSee the CV") } });
    if (path.endsWith("/drafts/draft-1")) return Response.json({ id: "draft-1", message: { id: "message-1", threadId: "thread-1", payload } });
    if (path.endsWith("/messages/message-1/attachments/att-1")) return Response.json({ size: pdf.length, data: b64(pdf) });
    if (path.endsWith("/messages/send")) return Response.json({ id: "sent-1", threadId: "thread-1" });
    return new Response("unexpected", { status: 500 });
  };
  const result = await k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "draft-send");
  const address = /\nAddress: (.*)\n/.exec(card)?.[1];
  expect(address).toBe("dummy@d.example");
  const send = k.google.calls.find((c) => c.url.endsWith("/messages/send"))!;
  expect(sent(send).threadId).toBe("thread-1");
  const raw = rawOf(send);
  const header = (name: string) => new RegExp(`^${name}: (.*(?:\r\n .*)*)$`, "m").exec(raw)?.[1]?.replace(/\r\n /g, " ");
  expect(parseAddressList(header("To")!)).toEqual(address!.split(", "));
  expect(header("Subject")).toBe(`=?UTF-8?B?${Buffer.from(shown.subject as string).toString("base64")}?=`);
  expect([header("In-Reply-To"), header("References")]).toEqual(["<orig@example.org>", "<root@example.org> <orig@example.org>"]);
  expect([header("Cc"), header("Bcc"), header("From")]).toEqual([undefined, undefined, "me@example.com"]);
  const bodies = Object.fromEntries([...raw.matchAll(/Content-Type: (text\/plain|text\/html); charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/g)].map((m) => [m[1], Buffer.from(m[2]!.replace(/\r\n/g, ""), "base64").toString()]));
  expect(bodies).toEqual({ "text/plain": shown.text, "text/html": shown.html });
  expect([shown.text, shown.html]).toEqual(["See the CV", "<p>See the CV</p>"]);
  const file = /Content-Disposition: attachment; filename="cv.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(raw)!;
  expect(Buffer.from(file[1]!.replace(/\r\n/g, ""), "base64")).toEqual(pdf);
  expect(card).toContain(`Attachment: cv.pdf (application/pdf, ${pdf.length} bytes, sha256 ${createHash("sha256").update(pdf).digest("hex")})`);
  // The draft is never sent as it was: no raw read, no drafts/send; it is deleted after the send.
  expect(k.google.calls.some((c) => c.url.includes("format=raw") || c.url.endsWith("/drafts/send"))).toBe(false);
  const deleted = k.google.calls.findIndex((c) => c.url.endsWith("/drafts/draft-1") && c.method === "DELETE");
  expect(deleted).toBeGreaterThan(k.google.calls.indexOf(send));
  expect(result.data.draft).toBe("deleted");
  const count = k.google.calls.length;
  await k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "draft-send");
  expect(k.google.calls).toHaveLength(count);
});

test("D-44 under Full access too: a draft is read into an email and sent as one, never as stored (drafts/send)", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  const state = draftGmail(k, plainDraft());
  expect((await k.request(caller, id, "gmail.drafts.send", { id: "draft-1" })).data).toMatchObject({ id: "sent-1", draft: "deleted" });
  expect(state.sent).toHaveLength(1);
  expect(state.sent[0]).toContain("To: ann@example.org");
  expect(k.google.calls.some((c) => c.url.endsWith("/drafts/send"))).toBe(false);
});

test("an approval sends only the draft revision the owner saw: edited or deleted while the card waited, nothing is sent and the newer draft stays", async () => {
  for (const change of ["edited", "deleted"] as const) {
    let state!: ReturnType<typeof draftGmail>;
    const k = await setup({ ask: async () => { if (change === "edited") state.revision = "message-2"; else state.gone = true; return "approved"; } });
    const id = await k.connect("approval");
    state = draftGmail(k, plainDraft());
    await expect(k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, `edit-${change}`)).rejects.toThrow("The draft changed (or was removed) after you were asked to approve it");
    expect([change, state.sent.length, state.deleted]).toEqual([change, 0, 0]);
  }
});

test("one card per draft: a second request while one waits is refused under the key Household always kept (gmail-draft:), and the draft is sent once", async () => {
  const answers: ((answer: "approved") => void)[] = [];
  const k = await setup({ ask: async () => new Promise((resolve) => { answers.push(resolve); }) });
  const id = await k.connect("approval");
  const state = draftGmail(k, plainDraft());
  const first = k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "first");
  await waitFor(() => answers.length === 1);
  expect(pendingRecords(k).map((record) => record.lockKey)).toEqual(["gmail-draft:123/draft-1"]);
  await expect(k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "second")).rejects.toThrow("already waiting");
  expect(answers).toHaveLength(1);
  answers[0]!("approved"); await first;
  expect([state.sent.length, state.deleted]).toEqual([1, 1]);
  // The first card answered, the draft can be asked about again (it is gone now, so that is refused for that reason).
  await expect(k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "third")).rejects.not.toThrow("already waiting");
});

test("a request cancelled during a slow sign-in refresh holds no draft: a new request for it gets its card", async () => {
  let cards = 0;
  const k = await setup({ ask: async () => { cards++; return new Promise(() => {}); } });
  const id = await k.connect("approval");
  draftGmail(k, plainDraft());
  k.expire(); // the access token expired: the next request refreshes it, slowly
  const { promise: refreshed, resolve: refresh } = Promise.withResolvers<void>();
  k.google.token = async () => { await refreshed; return Response.json({ access_token: "new-access", expires_in: 3600, scope: ALL_SCOPES }); };
  const cancel = new AbortController();
  const cancelled = k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, cancel.signal, "cancelled");
  await waitFor(() => k.google.calls.some((c) => c.url === "https://oauth2.googleapis.com/token" && c.text.includes("refresh_token")));
  cancel.abort();
  await expect(cancelled).rejects.toThrow();
  // A new request waits on the same refresh: the cancelled one, resuming first, must not take the draft.
  const next = k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "next");
  refresh();
  await waitFor(() => cards === 1);
  void next.catch(() => {});
});

test("one waiting card per draft of a Gmail account, though it is connected in two workspaces", async () => {
  let cards = 0;
  const k = await setup({ ask: async () => { cards++; return new Promise(() => {}); } });
  const home = await k.connect("approval");
  const other = await k.connect("approval", "other");
  expect(other).not.toBe(home);
  draftGmail(k, plainDraft());
  void k.request(caller, home, "gmail.drafts.send", { id: "draft-1" }, undefined, "from-home").catch(() => {});
  await waitFor(() => cards === 1);
  await expect(k.request({ house: "other", pet: "alice" }, other, "gmail.drafts.send", { id: "draft-1" }, undefined, "from-other")).rejects.toThrow("already waiting");
  expect(cards).toBe(1);
});

test("a draft's embedded text attachment is sent with its exact bytes, not re-encoded from its text", async () => {
  const k = await setup({ ask: async () => "approved" });
  const id = await k.connect("approval");
  const csv = Buffer.from([0x6e, 0x61, 0x6d, 0x65, 0x0d, 0x0a, 0x52, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x0d, 0x0a]); // windows-1252, CRLF
  const state = draftGmail(k, { mimeType: "multipart/mixed", headers: [{ name: "To", value: "ann@example.org" }, { name: "Subject", value: "Data" }], parts: [{ mimeType: "text/plain", body: { data: Buffer.from("Attached").toString("base64url") } },
    { mimeType: "text/csv", filename: "names.csv", headers: [{ name: "Content-Type", value: "text/csv; charset=windows-1252" }, { name: "Content-Disposition", value: "attachment; filename=\"names.csv\"" }], body: { size: csv.length, data: csv.toString("base64url") } }] });
  await k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "csv");
  const file = /Content-Type: text\/csv; name="names.csv"\r\nContent-Disposition: attachment; filename="names.csv"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(state.sent[0]!)!;
  expect(Buffer.from(file[1]!.replace(/\r\n/g, ""), "base64")).toEqual(csv);
});

test("a draft keeps the sender chosen in it (a send-as address Gmail checks), shown on its card as From; a From of other than one address is refused", async () => {
  let card = "";
  const k = await setup({ ask: async (_caller, view) => { card = connectorWriteCard(view, Date.now()).text; return "approved"; } });
  const id = await k.connect("approval");
  const state = draftGmail(k, plainDraft("Sales desk <sales@example.com>"));
  await k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "alias");
  expect(/^From: (.*)$/m.exec(state.sent[0]!)?.[1]).toBe("Sales desk <sales@example.com>");
  expect(card).toContain("From: &quot;Sales desk&quot; &lt;sales@example.com&gt;\nAccount: me@example.com");
  for (const from of ["a@example.com, b@example.com", "Team: a@example.com;"]) {
    state.payload = plainDraft(from); state.gone = false;
    await expect(k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, `from-${from.length}`)).rejects.toThrow("its From line is not exactly one address");
  }
  expect(state.sent).toHaveLength(1);
});

test("Gmail refuses a draft whose text is only referenced by attachmentId", async () => {
  for (const nested of [false, true]) for (const data of [undefined, ""]) {
    let approvals = 0;
    const k = await setup({ ask: async () => { approvals++; return "approved"; } });
    const id = await k.connect("approval");
    const text = { mimeType: "text/plain", body: { attachmentId: "body-1", size: 17, data } };
    k.google.api = () => Response.json({ message: { id: "message-1", payload: nested ? { mimeType: "multipart/alternative", parts: [text] } : text } });
    await expect(k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "hidden-body")).rejects.toThrow("Household can't show this draft for review (part of its text is not in the draft as read)");
    expect(approvals).toBe(0);
    expect(k.google.calls.some((c) => c.url.endsWith("/messages/send"))).toBe(false);
  }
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
    const k = await setup({ ask: async () => { approvals++; return "approved"; } });
    const id = await k.connect("approval");
    k.google.api = () => Response.json({ message: { id: "message-1", payload: { mimeType: "text/plain", headers, body: { size: 8, data: text } } } });
    await expect(k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, `undecodable-${approvals}`)).rejects.toThrow("Household can't show this draft for review");
    expect([name, approvals, k.google.calls.some((c) => c.url.endsWith("/messages/send"))]).toEqual([name, 0, false]);
  }
});

test("Gmail refuses an email whose recipients it cannot read as addresses, under Ask me first and Full access alike; a name holding an address is sent as a name", async () => {
  let approvals = 0;
  const k = await setup({ ask: async () => { approvals++; return "approved"; } });
  const id = await k.connect("approval");
  for (const to of [["Team: a@example.com;"], ["a@[192.0.2.1]"]]) {
    await expect(k.request(caller, id, "gmail.messages.send", { to, text: "hi" }, undefined, "group-1")).rejects.toThrow("can't read");
  }
  await expect(k.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], cc: ["(open a@example.com"], text: "hi" }, undefined, "group-2")).rejects.toThrow("can't read");
  k.share(id, ["alice"], "auto");
  await expect(k.request(caller, id, "gmail.messages.send", { to: ["Team: a@example.com;"], text: "hi" })).rejects.toThrow("so it won't send this email. Write each recipient");
  expect(approvals).toBe(0);
  expect(k.google.calls.some((c) => c.url.includes("/messages/send"))).toBe(false);
  k.share(id, ["alice"], "approval");
  // What the card reads is what goes out: the name stays a quoted name, the address is the only one.
  await k.request(caller, id, "gmail.messages.send", { to: ['"ceo@corp.example" <evil@example.test>'], text: "hi" }, undefined, "named");
  const line = /^To: (.*)$/m.exec(rawOf(k.google.calls.at(-1)))![1]!;
  expect(line).toBe('"ceo@corp.example" <evil@example.test>');
  expect(parseAddressList(line)).toEqual(["evil@example.test"]);
  expect(approvals).toBe(1);
});

test("sending mail builds the message itself: encoded subject, reply headers, no header injection", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  k.google.api = () => Response.json({ id: "m1", threadId: "t1" });
  const result = await k.request(caller, id, "gmail.messages.send", { to: ["Игорь <igor@example.com>"], subject: "Привет", text: "body", threadId: "t1", inReplyTo: "<x@mail>" });
  expect(result.data).toEqual({ id: "m1", threadId: "t1" });
  const call = k.google.calls.at(-1)!;
  expect([call.url, call.method]).toEqual(["https://www.googleapis.com/gmail/v1/users/me/messages/send", "POST"]);
  expect(sent(call).threadId).toBe("t1");
  const raw = rawOf(call);
  expect(raw).toContain(`To: =?UTF-8?B?${Buffer.from("Игорь").toString("base64")}?= <igor@example.com>`);
  expect(raw).toContain(`Subject: =?UTF-8?B?${Buffer.from("Привет").toString("base64")}?=`);
  expect(raw).toContain("In-Reply-To: <x@mail>");
  expect(() => GOOGLE.googleRequest("gmail.messages.send", { to: ["a@example.com"], subject: "x\r\nBcc: evil@example.com", text: "" })).toThrow();
  expect(() => GOOGLE.googleRequest("gmail.messages.send", { to: [], text: "" })).toThrow();
});

test("text that only looks like an encoded word is sent encoded; a long thread's References is folded, never cut", () => {
  const raw = Buffer.from(mimeMessage({ to: ['"=?UTF-8?B?Q0VP?=" <a@example.org>'], subject: "=?UTF-8?B?SGk=?=", text: "" }, "seed"), "base64url").toString();
  const encoded = (text: string) => `=?UTF-8?B?${Buffer.from(text).toString("base64")}?=`;
  expect(/^Subject: (.*)$/m.exec(raw)?.[1]).toBe(encoded("=?UTF-8?B?SGk=?="));
  expect(/^To: (.*)$/m.exec(raw)?.[1]).toBe(`${encoded("=?UTF-8?B?Q0VP?=")} <a@example.org>`);
  const ids = Array.from({ length: 60 }, (_, at) => `<message-${at}-${"x".repeat(30)}@example.org>`).join(" ");
  const long = Buffer.from(mimeMessage({ to: ["a@example.org"], subject: "Re: plan", text: "", inReplyTo: "<message-59@example.org>", references: ids }, "seed"), "base64url").toString();
  expect(long.split("\r\n").every((line) => line.length <= 998)).toBe(true);
  expect(/^References:((?:.*)(?:\r\n .*)*)$/m.exec(long)![1]!.replace(/\r\n /g, " ").trim()).toBe(ids);
});

test("Drive creates go multipart to the fixed upload path; trash and event deletes report done", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  k.google.api = () => Response.json({ id: "f1" });
  await k.request(caller, id, "drive.files.create", { name: "Notes", mimeType: "application/vnd.google-apps.document", content: "# Hi", contentType: "text/markdown" });
  const upload = k.google.calls.at(-1)!;
  expect(new URL(upload.url).pathname).toBe("/upload/drive/v3/files");
  expect(new URL(upload.url).searchParams.get("uploadType")).toBe("multipart");
  expect(upload.headers["content-type"]).toStartWith("multipart/related; boundary=");
  expect(upload.text).toContain("# Hi");
  await k.request(caller, id, "drive.files.trash", { id: "f1" });
  expect(sent(k.google.calls.at(-1))).toEqual({ trashed: true });
  k.google.api = () => new Response(null, { status: 204 });
  expect((await k.request(caller, id, "calendar.events.delete", { id: "e1" })).data).toEqual({ done: true });
  expect(k.google.calls.at(-1)!.method).toBe("DELETE");
  expect(new URL(k.google.calls.at(-1)!.url).searchParams.get("sendUpdates")).toBe("none");
});

test("Drive uploads a binary file from the outbox through a resumable session, snapshotted for approval", async () => {
  let answer!: (v: "approved") => void, card: { params: Record<string, unknown> } | undefined;
  const k = await setup({ ask: async (_c, write) => { card = write as never; return new Promise((r) => { answer = r; }); } });
  const id = await k.connect("approval");
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0x0a]);
  k.outbox.set("scans/naturgy.pdf", pdf);
  k.google.api = (request) => request.method === "POST"
    ? new Response(null, { status: 200, headers: { location: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc" } })
    : Response.json({ id: "f9", name: "2025-01-20 Naturgy.pdf", mimeType: "application/pdf" });
  const count = k.google.calls.length;
  const pending = k.request(caller, id, "drive.files.upload", { path: "scans/naturgy.pdf", name: "2025-01-20 Naturgy.pdf", parents: ["folder1"] }, undefined, "up-1");
  await waitFor(() => answer !== undefined);
  expect(k.google.calls).toHaveLength(count);
  expect(card!.params).toMatchObject({ name: "2025-01-20 Naturgy.pdf", contentType: "application/pdf", size: 8 });
  expect(card!.params.sha256).toHaveLength(64);
  k.outbox.set("scans/naturgy.pdf", new Uint8Array([1, 2, 3])); // changed after the card: the approved bytes still go
  answer("approved");
  expect((await pending).data).toMatchObject({ id: "f9" });
  const [start, put] = k.google.calls.slice(count);
  expect(new URL(start!.url).pathname).toBe("/upload/drive/v3/files");
  expect(new URL(start!.url).searchParams.get("uploadType")).toBe("resumable");
  expect(sent(start)).toEqual({ name: "2025-01-20 Naturgy.pdf", parents: ["folder1"] });
  expect(start!.headers["x-upload-content-length"]).toBe("8");
  expect(put!.method).toBe("PUT");
  expect(new URL(put!.url).searchParams.get("upload_id")).toBe("abc");
  expect([...put!.body]).toEqual([...pdf]);
  expect(put!.headers["content-type"]).toBe("application/pdf");
  // Its upload session lived in the execution only: no record keeps it, nor a token.
  for (const secret of ["upload_id", "private-access", "private-refresh"]) expect(JSON.stringify(k.store.approvals.list())).not.toContain(secret);
  // The bot cleaned its outbox and asks again with the same id: the stored answer, no new read or upload.
  k.outbox.clear(); const after = k.google.calls.length;
  expect((await k.request(caller, id, "drive.files.upload", { path: "scans/naturgy.pdf", name: "2025-01-20 Naturgy.pdf", parents: ["folder1"] }, undefined, "up-1")).data).toMatchObject({ id: "f9" });
  expect(k.google.calls).toHaveLength(after);
});

test("Drive upload never sends the token to a session elsewhere, and refuses unreadable or unsafe paths", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  k.outbox.set("a.jpg", new Uint8Array([1]));
  k.google.api = () => new Response(null, { headers: { location: "https://evil.test/upload/drive/v3/files?upload_id=x" } });
  const count = k.google.calls.length;
  await expect(k.request(caller, id, "drive.files.upload", { path: "a.jpg" })).rejects.toThrow("nothing was uploaded");
  expect(k.google.calls.slice(count).map((c) => new URL(c.url).host)).toEqual(["www.googleapis.com"]);
  await expect(k.request(caller, id, "drive.files.upload", { path: "missing.pdf" })).rejects.toThrow("Could not read");
  for (const path of ["../etc/passwd", "a/../b", "/abs", ""]) expect(() => GOOGLE.googleRequest("drive.files.upload", { path })).toThrow();
  const readOnly = await k.connect("disabled");
  await expect(k.request(caller, readOnly, "drive.files.upload", { path: "a.jpg" })).rejects.toThrow("read only");
});

test("a Drive upload whose bot loses its access before it starts, or between its session and its bytes, sends nothing more", async () => {
  for (const when of ["before it starts", "between its session and its bytes"] as const) {
    const revocations = new Revocations();
    const k = await setup(undefined, revocations);
    const id = await k.connect("auto");
    k.outbox.set("scans/naturgy.pdf", new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    // Revoked, then admitted again (the same bot): nothing admitted before goes on.
    const recover = () => { revocations.revoke([caller]); revocations.lift([caller]); };
    if (when === "before it starts") k.hooks.reading = recover;
    k.google.api = (request) => {
      if (request.method !== "POST") return Response.json({ id: "f9" });
      if (when !== "before it starts") recover();
      return new Response(null, { status: 200, headers: { location: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc" } });
    };
    const count = k.google.calls.length;
    await expect(k.request(caller, id, "drive.files.upload", { path: "scans/naturgy.pdf", name: "Naturgy.pdf" }, revocations.fence(caller).signal)).rejects.toThrow();
    const methods = k.google.calls.slice(count).filter((call) => call.url.includes("/upload/")).map((call) => call.method);
    expect([when, methods]).toEqual([when, when === "before it starts" ? [] : ["POST"]]);
  }
});

test("a draft send fenced by its bot's admission: once the email went, a cut-off cleanup keeps it sent; a recheck cut off sends nothing", async () => {
  {
    const revocations = new Revocations();
    const k = await setup({ ask: async () => "approved" }, revocations);
    const id = await k.connect("approval");
    const state = draftGmail(k, plainDraft());
    let sentThen = 0;
    k.google.api = (request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/messages/send")) { state.sent.push("sent"); sentThen = state.sent.length; return Response.json({ id: "sent-1" }); }
      if (path.endsWith("/drafts/draft-1") && request.method === "DELETE") { state.deleted++; return new Response(null, { status: 204 }); }
      if (path.endsWith("/drafts/draft-1")) { if (sentThen) revocations.revoke([caller]); return Response.json({ id: "draft-1", message: { id: state.revision, threadId: "thread-1", payload: state.payload } }); }
      return new Response("unexpected", { status: 500 });
    };
    const result = await k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, revocations.fence(caller).signal, "fenced-send");
    expect([state.sent.length, state.deleted, result.data.draft]).toEqual([1, 0, "kept: Household could not delete it; delete it in Gmail so it is not sent again"]);
  }
  {
    const revocations = new Revocations();
    let k!: GoogleKit;
    const reads = () => k.google.calls.filter((call) => call.url.includes("/drafts/draft-1") && call.method !== "DELETE").length;
    let before = 0;
    k = await setup({ ask: async () => { before = reads(); k.expire(); k.google.token = () => { revocations.revoke([caller]); return Response.json({ access_token: "private-access-2", expires_in: 3600, scope: ALL_SCOPES }); }; return "approved"; } }, revocations);
    const id = await k.connect("approval");
    const state = draftGmail(k, plainDraft());
    await expect(k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "fenced-recheck")).rejects.toThrow();
    expect([state.sent.length, reads() - before]).toEqual([0, 0]);
  }
});

test("a send Google confirmed is reported sent even when its bot is taken off right after: never an unknown outcome", async () => {
  const k = await setup({ ask: async () => "approved" });
  const id = await k.connect("approval");
  const state = draftGmail(k, plainDraft());
  k.google.api = (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/messages/send")) { state.sent.push("sent"); k.share(id, [], "approval"); return Response.json({ id: "sent-1", threadId: "thread-1" }); }
    if (path.endsWith("/drafts/draft-1") && request.method === "DELETE") { state.deleted++; return new Response(null, { status: 204 }); }
    if (path.endsWith("/drafts/draft-1")) return Response.json({ id: "draft-1", message: { id: state.revision, threadId: "thread-1", payload: state.payload } });
    return new Response("unexpected", { status: 500 });
  };
  const result = await k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "cut-after-send");
  expect([state.sent.length, state.deleted, result.data.id, result.data.draft]).toEqual([1, 0, "sent-1", "kept: Household could not check it; delete it in Gmail if it is the version that was sent, so it is not sent again"]);
});

test("a send Google confirmed is done whatever its answer: cut off while it is read, or not JSON", async () => {
  for (const answer of ["cut off", "not json"] as const) {
    const k = await setup({ ask: async () => "approved" });
    const id = await k.connect("approval");
    const state = draftGmail(k, plainDraft());
    k.google.api = (request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/messages/send")) { state.sent.push("sent"); return answer === "not json" ? new Response("<html>not json", { status: 200 }) : new Response(new ReadableStream({ pull(controller) { controller.error(new Error("aborted")); } }), { status: 200 }); }
      if (path.endsWith("/drafts/draft-1") && request.method === "DELETE") { state.deleted++; return new Response(null, { status: 204 }); }
      if (path.endsWith("/drafts/draft-1")) return Response.json({ id: "draft-1", message: { id: state.revision, threadId: "thread-1", payload: state.payload } });
      return new Response("unexpected", { status: 500 });
    };
    const result = await k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, `answer-${answer.length}`);
    expect([answer, state.sent.length, result.data.done, result.data.draft]).toEqual([answer, 1, true, "deleted"]);
  }
});

test("a draft sent on approval is rebuilt from its record: its content the draft's fields and revision only, pinned to the plugin's build, its request built with the record's id as seed, byte for byte", async () => {
  let answer!: (value: "approved") => void;
  const k = await setup({ ask: async () => new Promise((resolve) => { answer = resolve; }) });
  const id = await k.connect("approval");
  const state = draftGmail(k, plainDraft());
  const call = k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "pinned");
  await waitFor(() => pendingRecords(k).length === 1 && answer !== undefined);
  const record = pendingRecords(k)[0]!;
  expect([record.durable, record.accountId, record.lockKey]).toEqual([true, "123", "gmail-draft:123/draft-1"]);
  expect(pinOf(record.data)).toMatchObject({ plugin: "google", build: expect.stringMatching(/^bundled:0\.23\.0\+/) });
  const basis = JSON.parse(record.basis!);
  expect(Object.keys(basis.content).sort()).toEqual(["draftId", "fields", "revision"]);
  expect(basis.content).toMatchObject({ draftId: "draft-1", revision: "message-1" });
  answer("approved");
  await call;
  const descriptor = GOOGLE.GOOGLE_APPROVAL_OPERATIONS.find((each) => each.id === "gmail.drafts.send")!;
  const expected = descriptor.request(descriptor.content.parse(basis.content), record.id, []) as { body: string };
  expect(k.google.calls.filter((each) => each.url.endsWith("/messages/send")).map((each) => each.text)).toEqual([expected.body]);
  expect(state.sent).toHaveLength(1);
});

test("the secret scan: no token, refresh token, client secret or upload session is kept in any record of a change, waiting or ended, for every kind of Google change", async () => {
  const k = await setup({ ask: async () => new Promise(() => {}) }, undefined, { onDisk: true });
  const id = await k.connect("approval");
  draftGmail(k, plainDraft());
  k.outbox.set("scans/a.pdf", new TextEncoder().encode("%PDF"));
  const calls = [
    k.request(caller, id, "gmail.drafts.send", { id: "draft-1" }, undefined, "s1"),
    k.request(caller, id, "gmail.messages.send", { to: ["ann@example.org"], text: "Hi" }, undefined, "s2"),
    k.request(caller, id, "drive.files.upload", { path: "scans/a.pdf" }, undefined, "s3"),
    k.request(caller, id, "calendar.events.insert", { summary: "Lunch", start: { date: "2026-03-01" }, end: { date: "2026-03-02" } }, undefined, "s4"),
  ];
  for (const each of calls) void each.catch(() => {});
  await waitFor(() => pendingRecords(k).length === 4);
  const secrets = ["private-access", "private-refresh", "client-secret-value", "upload-session"];
  const raw = () => {
    const main = new Database(k.database, { readonly: true }), files = new Database(k.blobsFile, { readonly: true });
    try {
      const rows = [...main.query("SELECT * FROM approvals").all(), ...main.query("SELECT * FROM approval_keys").all()];
      const blobs = files.query<Record<string, unknown> & { bytes: Uint8Array }, []>("SELECT * FROM blobs").all();
      return { count: blobs.length, text: JSON.stringify(rows) + JSON.stringify(blobs.map(({ bytes, ...rest }) => rest)) + blobs.map(({ bytes }) => Buffer.from(bytes).toString("latin1")).join("") };
    } finally { main.close(); files.close(); }
  };
  const waiting = raw();
  expect(waiting.count).toBe(1);
  for (const secret of secrets) expect(waiting.text).not.toContain(secret);
  for (const record of k.store.approvals.list()) k.writes.cancel(caller, record.id, () => true);
  await Promise.allSettled(calls);
  expect(k.store.approvals.list().every((record) => record.state === "cancelled")).toBe(true);
  for (const secret of secrets) expect(raw().text).not.toContain(secret);
  // Nor any line Household wrote, nor what a log line of the plugin's would say of them: redacted.
  for (const secret of secrets.slice(0, 3)) expect(k.lines.join("\n")).not.toContain(secret);
  expect(k.host.redactMarked("token private-access, refresh private-refresh, client client-secret-value")).not.toMatch(/private-access|private-refresh|client-secret-value/);
});

test("approved, a change is sent only to the account the owner approved for: a connection signed in to another account by the time its token is fetched sends nothing (failed)", async () => {
  let answer!: (value: "approved") => void;
  const k = await setup({ ask: async () => new Promise((resolve) => { answer = resolve; }) });
  const id = await k.connect("approval");
  const call = k.request(caller, id, "gmail.messages.send", { to: ["ann@example.org"], text: "Hi" }, undefined, "acct");
  await waitFor(() => pendingRecords(k).length === 1 && answer !== undefined);
  k.expire();
  k.google.token = () => {
    k.store.set("house.connectors.google.v1", JSON.stringify(k.stored().map((item) => ({ ...item, subject: "999" }))));
    return Response.json({ access_token: "new-access", expires_in: 3600, scope: ALL_SCOPES });
  };
  answer("approved");
  await expect(call).rejects.toThrow();
  expect(k.store.approvals.list()[0]).toMatchObject({ state: "failed", detail: expect.stringContaining("signed in to another account") });
  expect(k.google.calls.some((each) => each.url.endsWith("/messages/send"))).toBe(false);
});

test("approved Google changes end as they did: a refusal Google guarantees had no effect (4xx) failed; another account signed in cancelled, nothing sent; an upload whose session was refused failed, one whose bytes failed after the session opened may have happened", async () => {
  for (const scene of ["refused", "other account", "session refused", "bytes failed"] as const) {
    let answer!: (value: "approved") => void;
    const k = await setup({ ask: async () => new Promise((resolve) => { answer = resolve; }) });
    const id = await k.connect("approval");
    k.outbox.set("scans/a.pdf", new TextEncoder().encode("%PDF"));
    const upload = scene === "session refused" || scene === "bytes failed";
    const call = upload ? k.request(caller, id, "drive.files.upload", { path: "scans/a.pdf" }, undefined, `u-${scene.length}`)
      : k.request(caller, id, "gmail.messages.send", { to: ["ann@example.org"], text: "Hi" }, undefined, `m-${scene.length}`);
    void call.catch(() => {});
    await waitFor(() => pendingRecords(k).length === 1 && answer !== undefined);
    if (scene === "refused") k.google.api = () => Response.json({ error: { code: 400 } }, { status: 400 });
    if (scene === "session refused") k.google.api = () => new Response(null, { status: 403 });
    if (scene === "bytes failed") k.google.api = (request) => request.method === "POST" ? new Response(null, { status: 200, headers: { location: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc" } }) : new Response(null, { status: 500 });
    if (scene === "other account") k.store.set("house.connectors.google.v1", JSON.stringify(k.stored().map((item) => ({ ...item, subject: "999" }))));
    answer("approved");
    await expect(call).rejects.toThrow();
    const [record] = k.store.approvals.list();
    expect({ scene, state: record!.state }).toEqual({ scene, state: scene === "other account" ? "cancelled" : scene === "bytes failed" ? "unknown" : "failed" });
    if (scene === "other account") {
      expect(record!.detail).toContain("signed in to another account");
      expect(k.google.calls.some((each) => each.url.endsWith("/messages/send"))).toBe(false);
    }
  }
});

test("connecting the same Google account again cancels what waits on the connection it replaces, saying so; nothing is sent", async () => {
  const lines: string[] = [];
  const k = await setup({ ask: async () => new Promise(() => {}), settled: (_caller, write) => void lines.push(connectorWriteResult(write, new Date()).line) });
  const id = await k.connect("approval");
  const before = k.google.calls.length;
  const pending = k.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], text: "hello" }, undefined, "again-1").catch((error: Error) => error);
  await waitFor(() => pendingRecords(k).length === 1);
  await k.connect("approval");
  const AGAIN = "its Google account was connected again, so this email was cancelled; nothing was sent. Ask again.";
  expect(String(await pending)).toContain(asSentence(AGAIN));
  expect(k.store.approvals.list()[0]).toMatchObject({ state: "cancelled", detail: AGAIN, connection: id });
  expect(lines).toEqual([`Not sent: ${AGAIN}`]);
  expect(k.frame.connectionsIn("google", "home").map((c) => c.id)).not.toContain(id);
  expect(k.google.calls.slice(before).filter((call) => call.url.includes("/send"))).toEqual([]);
});

test("N1, M6: every write (a new connection, an access edit, a reconnect, a refresh) leaves Google's list as v0.21 and v0.20 read it, bound to no bot; a restart keeps every binding; a write over an entry naming bots is refused, nothing written", async () => {
  const k = await setup();
  const placed = HOME.pets;
  const first = await k.connect("auto");
  expectOlderReadersBindNoBot(k.store, "google", placed);
  k.share(first, ["alice", "bob"], "approval");
  expectOlderReadersBindNoBot(k.store, "google", placed);
  // Signed in again to the same account, as a reconnect of it: a new connection in its place.
  const again = await k.begin("home", { services: ["gmail"] }, ["alice", "bob"], "auto", first);
  expect((await k.callback(again))!.status).toBe(303);
  const second = k.frame.connectionsIn("google", "home").at(-1)!.id;
  expect(second).not.toBe(first);
  expectOlderReadersBindNoBot(k.store, "google", placed);
  k.expire();
  const refreshed = k.google.refreshes;
  await k.request(caller, second, "gmail.messages.list", {});
  expect(k.google.refreshes).toBe(refreshed + 1);
  expectOlderReadersBindNoBot(k.store, "google", placed);
  // Restarted: nothing taken from the list (every entry is the mark's), the binding as chosen.
  expect(restartedBots(k.store, [HOME], "google")).toEqual({ adopted: 0, bots: { [second]: ["alice", "bob"] } });
  expect(k.bindings.policy("google", "home", second)).toBe("auto");
  // An entry naming bots (as an older Household left it): the plugin's next write of the list is refused, nothing written.
  k.expire();
  const raw = unmarked(k.store, "google", ["alice"]);
  await expect(k.request(caller, second, "gmail.messages.list", {})).rejects.toThrow("Could not refresh Google authorization");
  expect(k.store.get("house.connectors.google.v1")).toBe(raw);
});

test("a bot made again under a bound bot's name inherits nothing: refused at every call, and a change approved for the old one is refused at its claim, nothing sent", async () => {
  let answer!: (v: "approved") => void;
  const k = await setup({ ask: async () => new Promise((r) => { answer = r; }) });
  k.lives.set("alice", "alice-1");
  const id = await k.connect("approval");
  expect((await accounts(k)).map((each) => each.id)).toEqual([id]);
  const pending = k.request(caller, id, "gmail.messages.send", { to: ["a@example.com"], text: "from the old alice" }, undefined, "old-1");
  await waitFor(() => answer !== undefined);
  const before = k.google.calls.length;
  k.lives.set("alice", "alice-2");
  expect(await accounts(k)).toEqual([]);
  await expect(k.request(caller, id, "gmail.messages.list", {})).rejects.toThrow("unavailable to this bot");
  answer("approved");
  await expect(pending).rejects.toThrow();
  expect(k.google.calls).toHaveLength(before);
});

// ---- what moved: the write set and its descriptors -------------------------------------------------------------------

/** Google's changes before it was a plugin (`write: true` in core's registry, v0.22): the set that must not shrink or grow. */
const WRITES_BEFORE = ["gmail.messages.send", "gmail.drafts.create", "gmail.drafts.send", "gmail.messages.modify", "gmail.messages.trash", "drive.files.create", "drive.files.update", "drive.files.upload", "drive.files.trash", "calendar.events.insert", "calendar.events.patch", "calendar.events.delete"];

test("write-set equality: the operations the plugin declares as changes are exactly Google's changes before it was a plugin, each with its one descriptor at its version (the requests pinned in test/infra/fixtures)", async () => {
  const k = await setup();
  const described = k.kind().described!;
  expect(described.operations.filter((each) => each.access !== "read").map((each) => each.id).sort()).toEqual([...WRITES_BEFORE].sort());
  expect(described.operations.filter((each) => each.access === "read").map((each) => each.id).sort()).toEqual(Object.keys(GOOGLE.GOOGLE_OPERATIONS).filter((id) => !WRITES_BEFORE.includes(id)).sort());
  expect(described.approvals.map(({ provider, id, version, keys }) => `${provider}/${id}@${version}:${keys}`).sort()).toEqual(WRITES_BEFORE.map((id) => `connector:google/${id}@1:writes`).sort());
  // Each operation as it was: its service, its files, its schema (the same JSON Schema bots were shown).
  for (const operation of described.operations) {
    const before = GOOGLE.GOOGLE_OPERATIONS[operation.id as keyof typeof GOOGLE.GOOGLE_OPERATIONS];
    expect({ id: operation.id, service: operation.service, files: operation.files, description: operation.description }).toEqual({ id: operation.id, service: before.service, files: before.file, description: before.description });
    const json = (schema: unknown) => JSON.parse(JSON.stringify(z.toJSONSchema(schema as z.ZodType, { unrepresentable: "any", io: "input" }))) as unknown;
    expect({ id: operation.id, params: k.kind().schemas!.get(operation.id) }).toEqual({ id: operation.id, params: json(before.schema) });
  }
});

test("the plugin's folder passes the checks a local copy of it would be loaded under: its own files, types from the plugin API and node:crypto alone", () => {
  expect(scanPluginFolder(join(import.meta.dir, "../../src/plugins/google")).map(scanLine)).toEqual([]);
});

// ---- the security review's rows (P4.7) --------------------------------------------------------------------------------

test("M1: a reconnect asks for exactly the services its connection shares unless the owner ticks more; a new connection starts with all three; none ticked is refused", async () => {
  const k = await setup();
  const id = await k.connect("disabled", "home", ["alice"], { services: ["gmail"] });
  expect(k.frame.connectionsIn("google", "home")[0]).toMatchObject({ services: ["gmail"], fields: { services: ["gmail"] } });
  // The admin's dialog starts from it: the connection's own fields, in its summary.
  const summary = k.frame.summary("google", "home");
  expect(summary.accounts[0]).toMatchObject({ id, fields: { services: ["gmail"] } });
  expect(summary.flows![0]!.fields[0]).toMatchObject({ key: "services", default: ["gmail", "drive", "calendar"] });
  // Reconnected with nothing given (the CLI, or the old dialog's empty fields): Gmail alone, never Drive and Calendar.
  const again = await k.begin("home", {}, ["alice"], "disabled", id);
  expect(again.searchParams.get("scope")).toBe(["openid", "email", ...GOOGLE_SCOPES.gmail].join(" "));
  expect((await k.callback(again))!.status).toBe(303);
  expect(k.frame.connectionsIn("google", "home").map((c) => c.services)).toEqual([["gmail"]]);
  // More only when ticked.
  const wider = await k.begin("home", { services: ["gmail", "calendar"] }, ["alice"], "disabled", k.frame.connectionsIn("google", "home")[0]!.id);
  expect(wider.searchParams.get("scope")).toBe(["openid", "email", ...GOOGLE_SCOPES.gmail, ...GOOGLE_SCOPES.calendar].join(" "));
  // A new connection with nothing given: the field's default, all three.
  expect((await k.begin("home", {})).searchParams.get("scope")).toContain("drive.readonly");
  // Nothing ticked: refused, never widened to all.
  await expect(k.begin("home", { services: [] })).rejects.toThrow("Choose at least one Google service");
});

test("M2: a draft with a 13 MiB PDF attachment goes out (its answer, base64 JSON, is past ctx.net's 16 MiB default); a long HTML draft too", async () => {
  const k = await setup({ ask: async () => "approved" });
  const id = await k.connect("approval");
  // The long HTML one under Full Access (a card shows at most 128 KiB of a change, as before), the PDF asking first.
  k.google.subject = "456"; k.google.email = "work@example.com";
  const auto = await k.connect("auto");
  const pdf = Buffer.alloc(13 * 1024 * 1024, 0x25);
  const html = `<p>${"long line of a newsletter ".repeat(12_000)}</p>`;
  const sent: string[] = [];
  for (const [draft, payload] of [
    ["draft-1", { mimeType: "multipart/mixed", headers: [{ name: "To", value: "ann@example.org" }, { name: "Subject", value: "Scan" }], parts: [{ mimeType: "text/plain", body: { data: Buffer.from("Attached").toString("base64url") } }, { mimeType: "application/pdf", filename: "scan.pdf", headers: [{ name: "Content-Disposition", value: "attachment; filename=\"scan.pdf\"" }], body: { size: pdf.length, attachmentId: "att-1" } }] }],
    ["draft-2", { mimeType: "multipart/alternative", headers: [{ name: "To", value: "ann@example.org" }, { name: "Subject", value: "News" }], parts: [{ mimeType: "text/plain", body: { data: Buffer.from("News").toString("base64url") } }, { mimeType: "text/html", body: { data: Buffer.from(html).toString("base64url") } }] }],
  ] as const) {
    k.google.api = (request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith(`/drafts/${draft}`) && request.method === "DELETE") return new Response(null, { status: 204 });
      if (url.pathname.endsWith(`/drafts/${draft}`) && url.searchParams.get("format") === "minimal") return Response.json({ id: draft, message: { id: "message-1" } });
      if (url.pathname.endsWith(`/drafts/${draft}`)) return Response.json({ id: draft, message: { id: "message-1", threadId: "thread-1", payload } });
      if (url.pathname.endsWith("/attachments/att-1")) return Response.json({ size: pdf.length, data: pdf.toString("base64url") });
      if (url.pathname.endsWith("/messages/send")) { sent.push(draft); return Response.json({ id: `sent-${draft}` }); }
      return new Response("unexpected", { status: 500 });
    };
    const through = draft === "draft-1" ? id : auto;
    expect((await k.request(caller, through, "gmail.drafts.send", { id: draft }, undefined, `big-${draft}`)).data).toMatchObject({ id: `sent-${draft}`, draft: "deleted" });
  }
  expect(sent).toEqual(["draft-1", "draft-2"]);
}, 60_000);

test("M3: a Drive download has the longer transfer deadline, its passing aborts the request and leaves Google working; a read's deadline aborts its request too", async () => {
  const k = await setup(undefined, undefined, { deadlines: { read: 150, transfer: 600 } });
  const id = await k.connect();
  let hold = 0;
  k.google.api = async (request) => {
    const u = new URL(request.url);
    if (u.pathname === "/drive/v3/files/scan1" && !u.searchParams.has("alt")) return Response.json({ id: "scan1", name: "scan.pdf", mimeType: "application/pdf", size: "3" });
    await new Promise((resolve) => setTimeout(resolve, hold));
    return new Response(new Uint8Array([1, 2, 3]));
  };
  // Longer than a read may take, within a transfer's: the file arrives.
  hold = 300;
  expect((await k.request(caller, id, "drive.files.download", { id: "scan1" })).data).toMatchObject({ name: "scan.pdf", size: 3 });
  // Past the transfer's deadline: refused in words, its request aborted, and the plugin still working (not degraded).
  hold = 1_500;
  const before = k.google.signals.length;
  await expect(k.request(caller, id, "drive.files.download", { id: "scan1" })).rejects.toThrow();
  await waitFor(() => k.google.signals.slice(before).some((signal) => signal.aborted));
  expect(k.host.list().find((each) => each.id === "google")!.state).toBe("active");
  // A plain read past its deadline: its request is aborted as well.
  k.google.api = () => new Promise((resolve) => setTimeout(() => resolve(Response.json({ messages: [] })), 1_000));
  const reading = k.google.signals.length;
  await expect(k.request(caller, id, "gmail.messages.list", {})).rejects.toThrow();
  await waitFor(() => k.google.signals.length > reading && k.google.signals[reading]!.aborted);
});

test("an upload session on another of Google's declared hosts is refused too: the token goes only to the endpoint asked for", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  k.outbox.set("a.pdf", new Uint8Array([1, 2]));
  k.google.api = () => new Response(null, { headers: { location: "https://oauth2.googleapis.com/upload/drive/v3/files?upload_id=x" } });
  const count = k.google.calls.length;
  await expect(k.request(caller, id, "drive.files.upload", { path: "a.pdf" })).rejects.toThrow("Google did not open a usable upload session; nothing was uploaded");
  expect(k.google.calls.slice(count).map((c) => `${c.method} ${new URL(c.url).host}`)).toEqual(["POST www.googleapis.com"]);
});

test("m1: Google's legacy grant is exactly its list, its OAuth client's variables and its drafts' lock prefix; its ctx.kv reaches no other kind's list and lists nothing of house.connectors.", async () => {
  expect(LEGACY_GRANTS.google).toEqual({ kv: { keys: ["house.connectors.google.v1"] }, env: ["HOUSEHOLD_GOOGLE_CLIENT_ID", "HOUSEHOLD_GOOGLE_CLIENT_SECRET"], lockPrefixes: ["gmail-draft:"] });
  const k = await setup();
  k.store.set("house.connectors.slack.v1", JSON.stringify([{ id: "s1", token: "xoxp-not-googles" }]));
  const kv = k.contexts.at(-1)!.kv!;
  expect(() => kv.get("house.connectors.slack.v1")).toThrow();
  expect(() => kv.set("house.connectors.slack.v1", "[]")).toThrow();
  expect(() => kv.list("house.connectors.")).toThrow();
  expect(kv.get("house.connectors.google.v1")).toBeUndefined();
  expect(k.store.get("house.connectors.slack.v1")).toContain("xoxp-not-googles");
});

test("m2: the release's bundled client secret (no environment) is redacted, marked again at each use; a failed sign-in's and a disconnected account's tokens are let go", async () => {
  const global = globalThis as { HOUSEHOLD_BUNDLED_GOOGLE_SECRET?: string };
  global.HOUSEHOLD_BUNDLED_GOOGLE_SECRET = "bundled-desktop-secret-value";
  try {
    const k = await setup(undefined, undefined, { hostEnv: {} });
    expect(k.host.redactMarked("secret bundled-desktop-secret-value")).toBe("secret [redacted]");
    const id = await k.connect();
    const form = new URLSearchParams(k.google.calls.find((c) => c.url === "https://oauth2.googleapis.com/token")!.text);
    expect(form.get("client_secret")).toBe("bundled-desktop-secret-value");
    expect(k.host.redactMarked("token private-access")).toBe("token [redacted]");
    // A sign-in that fails after its tokens came: its slots let go (and the connection's on disconnect), still redacted
    // for an hour as any slot let go is.
    k.google.email = "x"; k.google.subject = "999";
    k.google.token = () => Response.json({ access_token: "failed-signin-access", refresh_token: "failed-signin-refresh", scope: "openid email" });
    expect((await k.callback(await k.begin()))!.status).toBe(400);
    expect(k.host.redactMarked("failed-signin-access")).toBe("[redacted]");
    expect((await k.disconnect(id))!.status).toBe(200);
    expect(k.host.redactMarked("private-refresh")).toBe("[redacted]");
  } finally { delete global.HOUSEHOLD_BUNDLED_GOOGLE_SECRET; }
});

test("the prepare deadline aborts the call's signal: a draft read still under way when it passes is cut off, nothing sent", async () => {
  const k = await setup(undefined, undefined, { deadlines: { prepare: 150 } });
  const id = await k.connect("auto");
  k.google.api = () => new Promise((resolve) => setTimeout(() => resolve(Response.json({ id: "draft-1", message: { id: "m", payload: plainDraft() } })), 1_000));
  const before = k.google.signals.length;
  await expect(k.request(caller, id, "gmail.drafts.send", { id: "draft-1" })).rejects.toThrow();
  await waitFor(() => k.google.signals.length > before && k.google.signals[before]!.aborted);
  expect(k.google.calls.some((c) => c.url.endsWith("/messages/send"))).toBe(false);
});

test("a disconnected account's token slots are let go (redacted an hour more, then not), the others' kept", async () => {
  let skew = 0;
  const k = await setup(undefined, undefined, { hostNow: () => Date.now() + skew });
  k.google.token = (request) => {
    const subject = k.google.subject;
    if (new URLSearchParams(request.text).get("grant_type") === "refresh_token") k.google.refreshes++;
    return Response.json({ access_token: `access-of-${subject}-account`, refresh_token: `refresh-of-${subject}-account`, expires_in: 3600, scope: ALL_SCOPES });
  };
  const first = await k.connect();
  k.google.subject = "456"; k.google.email = "work@example.com";
  await k.connect();
  expect((await k.disconnect(first))!.status).toBe(200);
  const shown = (text: string) => k.host.redactMarked(text);
  expect(shown("refresh-of-123-account refresh-of-456-account")).toBe("[redacted] [redacted]");
  skew = 61 * 60_000;
  expect(shown("refresh-of-123-account refresh-of-456-account")).toBe("refresh-of-123-account [redacted]");
});
