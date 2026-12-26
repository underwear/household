import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, readFileSync } from "node:fs";
import { approvalRunFile } from "../../src/infra/approval-store";
import { join } from "node:path";
import { builtDigest } from "../../src/app/plugin-connectors";
import { bundledFiles, bundledPlugins } from "../../src/app/plugins";
import { VERSION } from "../../src/app/version";
import { pinOf } from "../../src/core/approval-records";
import { waitFor } from "../helpers";
import { CLIENT_ENV, GoogleFake, type Received } from "../plugins/google-kit";
import { telegramOrigins } from "../plugins/telegram-kit";
import { FIXTURE, FIXTURE_CONNECTION, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * The upgrade to Google as a plugin (P4.7), from what main left: its database and its approvals' files, as main's own
 * code (Google in core, v0.22's records, P4.6's pins) wrote them, in a daemon of this version with Google's bundled
 * plugin and Google faked. Nothing breaks: the connections and their tokens stay as they were, the bindings too, and
 * each change waiting for the owner is carried over under the plugin (pinned now: the descriptors are the same code), is
 * decided as before, and sends exactly the request main would have sent; a draft waiting since then still holds its
 * lock (the key Household always kept).
 *
 * test/fixtures/google-upgrade was made by main at 278ac040 (v0.22 + P4.6), with the fixture's daemon
 * (household-fixture.ts) and core's GoogleConnectors over a fake Google:
 *   - the fixture's connection made writable with Ask me first (an older Household's entry, taken in at the start);
 *   - a second account connected through the admin's sign-in (Google's callback), Full access, then Ask me first;
 *   - the bot asked, each through its tool with a clientRequestId: an email (`gmail.messages.send`), a draft sent
 *     (`gmail.drafts.send`, with a PDF attachment: a blob and a `gmail-draft:` lock), a Drive upload (a blob) and a
 *     Calendar event, each left waiting with its card; then the daemon stopped, the files checkpointed and vacuumed.
 * expected.json holds what main's own descriptors built for each (`descriptor.request(content, id, blobs)`), and
 * approvals.run the run that last owned the records (the state folder's lineage file: the same install upgraded).
 */

const DIR = join(import.meta.dir, "..", "fixtures", "google-upgrade");
const FROM_MAIN = join(DIR, "household.db");
const BLOBS = join(DIR, "approval-blobs.db");
interface Expected { id: string; operation: string; idempotencyKey: string; lockKey: string | null; request: { method: string; url: string; headers: Record<string, string>; body: string } }
const EXPECTED = (JSON.parse(readFileSync(join(DIR, "expected.json"), "utf8")) as (Omit<Expected, "idempotencyKey"> & { clientRequestId: string })[]).map(({ clientRequestId, ...rest }) => ({ ...rest, idempotencyKey: clientRequestId }));
const WAIT = 10_000;
const SECOND = "36759b49-849a-46ec-bb37-055c2fee2136";
const SESSION = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=upgrade-session";

/** What main's database holds of Google: its list (tokens and all) and its bindings, read raw. */
function google(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return {
      list: (db.query("SELECT value FROM state WHERE key = 'house.connectors.google.v1'").get() as { value: string }).value,
      bindings: db.query("SELECT provider, house, connection, account, account_id, pets, write_policy FROM connector_bindings WHERE provider = 'google' ORDER BY connection").all(),
    };
  } finally { db.close(); }
}

/** Google faked as main's draft and the upgrade's changes need it; everything sent through `ctx.net` recorded in `received`. */
function fakeGoogle(received: Received[]) {
  const fake = new GoogleFake();
  const b64 = (text: string | Uint8Array) => Buffer.from(text).toString("base64url");
  const pdf = Buffer.from("%PDF-1.4 the fixture's attachment");
  fake.api = (request) => {
    received.push(request);
    const url = new URL(request.url);
    if (url.pathname.endsWith("/drafts/draft-7") && request.method === "DELETE") return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/drafts/draft-7") && url.searchParams.get("format") === "minimal") return Response.json({ id: "draft-7", message: { id: "revision-1" } });
    if (url.pathname.endsWith("/drafts/draft-7")) return Response.json({ id: "draft-7", message: { id: "revision-1", threadId: "thread-7", payload: {
      mimeType: "multipart/mixed", headers: [{ name: "From", value: "owner@example.com" }, { name: "To", value: "Ann <ann@example.org>" }, { name: "Subject", value: "Résumé" }, { name: "Content-Type", value: "multipart/mixed; boundary=outer" }],
      parts: [{ mimeType: "text/plain", body: { data: b64("See the CV") } }, { mimeType: "application/pdf", filename: "cv.pdf", headers: [{ name: "Content-Disposition", value: "attachment; filename=\"cv.pdf\"" }], body: { size: pdf.length, attachmentId: "att-1" } }],
    } } });
    if (url.pathname.endsWith("/attachments/att-1")) return Response.json({ size: pdf.length, data: b64(pdf) });
    if (url.pathname === "/upload/drive/v3/files" && request.method === "POST") return new Response(null, { status: 200, headers: { location: SESSION } });
    return Response.json({ id: `done-${received.length}` });
  };
  return fake;
}

const recordOf = (f: HouseholdFixture, id: string) => f.read((store) => store.approvals.get(id))!;

test("upgrade from main's own data: Google's connections, tokens and bindings stay as they were; each waiting change is carried over under the bundled plugin, decided as before, and sends exactly what main would have; a draft's lock still blocks a second card", async () => {
  const before = google(FROM_MAIN);
  expect(EXPECTED.map((each) => each.operation)).toEqual(["gmail.messages.send", "gmail.drafts.send", "drive.files.upload", "calendar.events.insert"]);
  const f = await householdFixture({ database: FROM_MAIN, blobs: BLOBS });
  // The same install (its state folder): the run that last owned the records, as main left it beside them.
  copyFileSync(join(DIR, "approvals.run"), approvalRunFile(f.paths.stateDir));
  // Upgraded right after main stopped: its changes' ten minutes have not run out (the files are fixed; time moves on).
  const db = new Database(join(f.paths.stateDir, "household.db"));
  try { db.run("UPDATE approvals SET expires_at = ? WHERE state = 'pending'", [Date.now() + 600_000]); } finally { db.close(); }
  f.runtime.output = () => "READY";
  const received: Received[] = [];
  const fake = fakeGoogle(received);
  const daemon = await f.start({ plugins: { bundled: bundledPlugins(), hostEnv: CLIENT_ENV }, outbound: { ...fake.outbound(), origins: telegramOrigins("http://127.0.0.1:1") } });
  try {
    await waitFor(() => f.lines.some((line) => line.includes("plugin Google (google 1.0.0) is on")), WAIT);
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    // The connections: the list as main left it, byte for byte (tokens untouched, every entry fail-closed already), and
    // the bindings as main's records had them.
    const after = google(join(f.paths.stateDir, "household.db"));
    expect(after.list).toBe(before.list);
    expect(after.bindings).toEqual(before.bindings);
    expect(before.bindings.map((row) => (row as { connection: string }).connection)).toEqual([SECOND, FIXTURE_CONNECTION]);
    // The admin lists both under the plugin's kind, with their bots and access.
    const listed = (await f.api("GET", `/api/houses/${FIXTURE.house}/connectors/google`))!.body as { plugin: string; connections: { id: string; account: string; bots: string[]; access: string; services: string[] }[] };
    expect(listed.plugin).toBe("google");
    expect(listed.connections.map(({ id, account, bots, access, services }) => ({ id, account, bots, access, services }))).toEqual([
      { id: FIXTURE_CONNECTION, account: "owner@example.com", bots: [FIXTURE.bot], access: "approval", services: ["gmail", "drive", "calendar"] },
      { id: SECOND, account: "work@example.com", bots: [FIXTURE.bot], access: "approval", services: ["gmail", "drive", "calendar"] },
    ]);
    // The waiting changes: still waiting, each pinned now to the bundled plugin's build (the CI pins its proof), with the
    // digest of exactly what main built; the lock key byte for byte.
    const build = `bundled:${VERSION}+${bundledFiles("google")}`;
    for (const each of EXPECTED) {
      const record = recordOf(f, each.id);
      expect({ op: each.operation, state: record.state, idempotencyKey: record.idempotencyKey, lockKey: record.lockKey ?? null, pin: pinOf(record.data) }).toEqual({ op: each.operation, state: "pending", idempotencyKey: each.idempotencyKey, lockKey: each.lockKey, pin: { plugin: "google", build, builtHash: builtDigest(each.request) } });
      expect(f.lines.some((line) => line.includes(`approval ${each.id.slice(0, 8)}: pinned to plugin Google (${build}), from before it was a plugin`))).toBe(true);
    }
    // The draft waiting since main still blocks a second card for it (the same key, `gmail-draft:<account>/<draft>`).
    const again = await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "household_connectors_google_request", arguments: { connection: FIXTURE_CONNECTION, operation: "gmail.drafts.send", clientRequestId: "upgrade-again", params: { id: "draft-7" } } } });
    expect(JSON.stringify(again)).toContain("A card to send this draft is already waiting for the owner's answer");
    expect(f.read((store) => store.approvals.list().filter((each) => each.state === "pending").length)).toBe(4);
    // Decided in the admin, each in turn: done, and its first request on the wire is what main built, byte for byte
    // (its token the connection's own, refreshed for the second account, whose token had expired).
    for (const each of EXPECTED) {
      const record = recordOf(f, each.id);
      const sent = received.length;
      let answer = await f.api("POST", `/api/approvals/${each.id}/decision`, { decision: "approve", fingerprint: record.fingerprint });
      for (let tries = 0; answer!.status === 409 && tries < 50; tries++) { await Bun.sleep(100); answer = await f.api("POST", `/api/approvals/${each.id}/decision`, { decision: "approve", fingerprint: record.fingerprint }); }
      expect([each.operation, answer!.status]).toEqual([each.operation, 200]);
      await waitFor(() => recordOf(f, each.id).state === "done", WAIT);
      const calls = received.slice(sent);
      // A draft is checked again first (its revision), then sent; else the request comes first.
      const at = each.operation === "gmail.drafts.send" ? 1 : 0;
      if (at) expect(calls[0]!.url).toBe("https://www.googleapis.com/gmail/v1/users/me/drafts/draft-7?format=minimal");
      const first = calls[at]!;
      const { authorization, ...headers } = first.headers;
      expect({ op: each.operation, method: first.method, url: first.url, headers, body: first.text }).toEqual({ op: each.operation, method: each.request.method, url: each.request.url, headers: each.request.headers, body: each.request.body });
      // The fixture's own account's token (good until 2100); the second's as main stored it, or refreshed once it expired.
      expect(each.operation.startsWith("gmail.") ? ["Bearer fake-access-token"] : ["Bearer fake-second-access", "Bearer private-access"]).toContain(authorization!);
      if (each.operation === "drive.files.upload") expect(calls.slice(at + 1).map((call) => [call.method, call.url, [...call.body]])).toEqual([["PUT", SESSION, [0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0x0a]]]);
      if (each.operation === "gmail.drafts.send") expect(calls.slice(at + 1).map((call) => [call.method, call.url])).toEqual([["GET", "https://www.googleapis.com/gmail/v1/users/me/drafts/draft-7?format=minimal"], ["DELETE", "https://www.googleapis.com/gmail/v1/users/me/drafts/draft-7"]]);
    }
    // Whatever the plugin wrote meanwhile (a refresh of the second account's token, once it expired) left its list
    // fail-closed, as every writer must: re-adoption takes nothing from it.
    const list = JSON.parse(google(join(f.paths.stateDir, "household.db")).list) as { id: string; pets: string[]; writePolicy: string }[];
    expect(list.map(({ id, pets, writePolicy }) => ({ id, pets, writePolicy }))).toEqual([FIXTURE_CONNECTION, SECOND].map((id) => ({ id, pets: ["(bots are chosen in Household 0.22 or later)"], writePolicy: "disabled" })));
  } finally { await daemon.stop(); }
}, 60_000);
