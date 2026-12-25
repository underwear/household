// Slack changes as stored approvals (P2.8): asked for approval, one is carried out by name from its record (its basis,
// an upload's file its blob), whatever run decides it; nothing of the call that asked is used.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { ApprovalService, NOT_WHAT_WAS_SHOWN } from "../../src/app/approvals";
import { ConnectorWrites, connectorWriteResult, oldCardClosing, type ApprovalCardHooks, type ConnectorWriteApproval, type ConnectorWriteView } from "../../src/app/connector-writes";
import { SlackConnectors } from "../../src/app/slack-connectors";
import { SLACK_READ_SCOPES, SLACK_WRITE_SCOPES } from "../../src/core/slack-connectors";
import type { House } from "../../src/core/household";
import { asSentence } from "../../src/core/approvals";
import { ApprovalBlobStore } from "../../src/infra/approval-blob-store";
import { basisBlobs, EXPORTED_DETAIL, runLineageFile, scrubExportedApprovals } from "../../src/infra/approval-store";
import type { SlackFetch } from "../../src/infra/slack/client";
import { SLACK_APPROVAL_OPERATIONS } from "../../src/infra/slack/operations";
import type { SlackUploadWire } from "../../src/infra/slack/files";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir, waitFor } from "../helpers";
import { recordedBindings } from "./connector-list-fixtures";

const caller = { house: "home", pet: "alice" };
const house: House = { name: "home", pets: [{ name: "alice" }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
const UPLOAD = SLACK_APPROVAL_OPERATIONS.find((each) => each.id === "files.upload")!;
const POST = SLACK_APPROVAL_OPERATIONS.find((each) => each.id === "chat.postMessage")!;
/** How a call ended within `ms`: its value or error, or "still waiting" (a call that never ends fails fast). */
const within = <T>(call: Promise<T>, ms = 2000): Promise<T | Error | "still waiting"> =>
  Promise.race([call.catch((error: Error) => error), Bun.sleep(ms).then(() => "still waiting" as const)]);
/** Slack's answer to each method, as a test sets it: an upload's three steps succeed unless told otherwise. */
type Answer = (method: string, init?: RequestInit) => Response | Promise<Response>;
const ok: Answer = (method) => method === "files.getUploadURLExternal" ? Response.json({ ok: true, file_id: "F123", upload_url: "https://files.slack.com/upload/v1/private-signed" })
  : method === "upload" ? new Response("OK") : Response.json({ ok: true, ts: "1700000000.000200", files: [{ id: "F123" }] });

/** One run of Household over the files in `dir`: its records, blobs, approvals' service and Slack connections. */
function run(dir: string, approval?: ConnectorWriteApproval) {
  const store = new SqliteStore(join(dir, "household.db")), blobs = new ApprovalBlobStore(join(dir, "approval-blobs.db"));
  const service = new ApprovalService({ store: store.approvals, blobs: () => blobs });
  const writes = new ConnectorWrites(store, approval ?? { ask: () => new Promise(() => {}) }, Date.now, 600_000, () => "life-1", undefined, service);
  const calls: { method: string; init?: RequestInit }[] = [];
  let answer: Answer = ok;
  const fetcher: SlackFetch = async (url, init) => {
    const target = new URL(url), method = target.hostname === "files.slack.com" ? "upload" : target.pathname.replace("/api/", "");
    if (method === "auth.test") return Response.json({ ok: true, team_id: "T123", team: "Personal", user_id: "U123", user: "igor" }, { headers: { "x-oauth-scopes": [...SLACK_READ_SCOPES, ...SLACK_WRITE_SCOPES].join(",") } });
    calls.push({ method, init });
    return answer(method, init);
  };
  const outbox = new Map([["clips/demo.mp4", new Uint8Array([1, 2, 3])]]);
  const files = { read: async (_c: unknown, path: string) => { const bytes = outbox.get(path); if (!bytes) throw new Error("gone"); return bytes; }, save: async () => "" };
  const slack = new SlackConnectors(store, { fetcher, files, writes, incarnation: () => "life-1", bindings: recordedBindings(store, () => "life-1") });
  slack.setHouses([house]);
  const lineage = runLineageFile(join(dir, "approvals.run"));
  /** The start's claim, as the daemon makes it, with Slack's operations declared. */
  const claim = () => {
    const claimed = store.approvals.claimStart({
      lineage, now: Date.now(), provider: (provider) => provider === "connector:slack",
      operation: (provider, operation, version) => SLACK_APPROVAL_OPERATIONS.some((each) => each.provider === provider && each.id === operation && each.version === version),
      blobs: (record) => blobs.holds(record.id, basisBlobs(record)),
    });
    service.keep(claimed.kept);
    return claimed;
  };
  const connect = async () => (await slack.connect("home", { token: "xoxp-private-token", pets: ["alice"], writePolicy: "approval" })).id;
  const decide = (id: string) => service.decide(id, "approve", { via: "admin", fingerprint: store.approvals.get(id)!.fingerprint });
  const pending = async () => { await waitFor(() => store.approvals.list().some((record) => record.state === "pending")); return store.approvals.list().find((record) => record.state === "pending")!; };
  /** The Slack connections as kept, changed in place (as a second writer, or a reconnect, would). */
  const edit = (change: (c: Record<string, unknown>) => void) => {
    const items = JSON.parse(store.get("house.connectors.slack.v1")!) as Record<string, unknown>[];
    items.forEach(change);
    store.set("house.connectors.slack.v1", JSON.stringify(items));
  };
  const stop = () => { service.stop(); writes.stop(); slack.stop(); };
  const sends = () => calls.filter((each) => each.method !== "oauth.v2.access");
  return { dir, store, blobs, service, writes, slack, calls, sends, outbox, claim, connect, decide, pending, edit, stop, answer: (f: Answer) => { answer = f; }, close: () => { stop(); store.close(); blobs.close(); } };
}

test("restart: a Slack upload waiting stays waiting, its file a blob; decided while Household starts it is refused; on a fresh card where the first was, one press uploads it once, from its blob, as its record rebuilds it", async () => {
  const dir = tempDir();
  // Its first card, where the chat's own wiring would post it.
  const first = run(dir, { ask: async (_caller, _write, _signal, _at, hooks) => { hooks?.posted({ channel: "slack:x", place: "place-1", ref: "card-1", split: false, format: "html", headline: "Send" }); return new Promise(() => {}); } });
  first.claim();
  const id = await first.connect();
  const call = first.slack.request(caller, id, "files.upload", { path: "clips/demo.mp4", channel_id: "C123", initial_comment: "Demo" }, undefined, "up-1");
  const asked = await first.pending();
  expect(asked).toMatchObject({ durable: true, accountId: "T123:U123", provider: "connector:slack", operation: "files.upload", operationVersion: 1, data: {} });
  expect(JSON.parse(asked.basis!).content).toEqual({ path: "clips/demo.mp4", channel_id: "C123", initial_comment: "Demo" });
  expect(first.blobs.get(asked.id).map((blob) => [...blob.bytes])).toEqual([[1, 2, 3]]);
  // Nothing went to Slack while it waits; the file changed meanwhile goes as it was asked.
  expect(first.sends()).toEqual([]);
  first.outbox.set("clips/demo.mp4", new Uint8Array([9, 9, 9, 9]));
  first.stop();
  expect(await within(call)).toMatchObject({ message: `Household is stopping; your request is still waiting for approval (${asked.id}).` });
  first.store.close(); first.blobs.close();

  /** The fresh card: where it was asked, and what it shows. */
  const fresh: { place: string; write: ConnectorWriteView; hooks: ApprovalCardHooks }[] = [];
  const second = run(dir, {
    ask: () => new Promise(() => {}),
    askAgain: async (_caller, write, place, _signal, hooks) => { fresh.push({ place: place.place, write, hooks }); hooks.posted({ channel: "slack:x", place: place.place, ref: "card-2", split: false, format: "html", headline: "Send" }); return new Promise(() => {}); },
  });
  expect(second.claim().kept).toEqual([asked.id]);
  expect(await second.decide(asked.id)).toMatchObject({ refused: "starting" });
  expect(second.service.adopt(() => undefined)).toEqual([asked.id]);
  await second.writes.repost([asked.id]);
  expect(fresh.map((each) => each.place)).toEqual(["place-1"]);
  expect(fresh[0]!.write.preview).toEqual(JSON.parse(asked.basis!).preview);
  expect(second.store.approvals.get(asked.id)!.cards.map((card) => [card.ref, card.reposts])).toEqual([["card-1", 0], ["card-2", 1]]);
  expect(await fresh[0]!.hooks.decide("approved", { channel: "slack:x", person: "U-owner" })).toEqual({ taken: "approved" });
  await waitFor(() => second.store.approvals.get(asked.id)!.state === "done");
  const record = second.store.approvals.get(asked.id)!;
  expect(record.decidedBy).toEqual({ via: "chat", channel: "slack:x", person: "U-owner" });
  const wire = UPLOAD.request(UPLOAD.content.parse(JSON.parse(record.basis!).content), asked.id, basisBlobs(record).map((info) => ({ ...info, bytes: new Uint8Array([1, 2, 3]) }))) as SlackUploadWire;
  expect(second.sends().map((each) => each.method)).toEqual(["files.getUploadURLExternal", "upload", "files.completeUploadExternal"]);
  const [start, bytes, complete] = second.sends();
  expect([start!.init!.body, new Headers(start!.init!.headers).get("authorization")]).toEqual([wire.start.body, "Bearer xoxp-private-token"]);
  expect(await (bytes!.init!.body as Blob).bytes()).toEqual(new Uint8Array([1, 2, 3]));
  expect(JSON.parse(complete!.init!.body as string)).toEqual({ files: [{ id: "F123", title: "demo.mp4" }], channel_id: "C123", initial_comment: "Demo" });
  expect(second.blobs.get(asked.id)).toEqual([]);
  // Never again: a second press, or the bot's replay, sends nothing.
  expect(await second.decide(asked.id)).toMatchObject({ refused: "not-waiting" });
  expect(await within(second.slack.request(caller, id, "files.upload", { path: "clips/demo.mp4", channel_id: "C123", initial_comment: "Demo" }, undefined, "up-1"))).toMatchObject({ trust: "external" });
  expect(second.sends()).toHaveLength(3);
  second.close();
}, 15_000);

test("a Slack connection disconnected while a change waits cancels it saying so: on its record, its card and to its bot, in this run and after a restart; nothing sent", async () => {
  // A message: said as one (what its card asks to send), never «this change»; to its bot, a sentence of its own.
  const GONE = "its Slack account was disconnected, so this Slack message was cancelled; nothing was sent.";
  const dir = tempDir();
  const lines: string[] = [];
  const settled = (_caller: unknown, write: ConnectorWriteView) => void lines.push(connectorWriteResult(write, new Date()).line);
  const first = run(dir, { ask: () => new Promise(() => {}), settled });
  first.claim();
  const id = await first.connect();
  const call = first.slack.request(caller, id, "chat.postMessage", { channel: "C123", text: "Hi" }, undefined, "gone-1");
  const asked = await first.pending();
  first.slack.disconnect("home", id);
  expect(String(await within(call))).toContain(`). ${asSentence(GONE)} Do not retry`);
  expect(first.store.approvals.get(asked.id)).toMatchObject({ state: "cancelled", detail: GONE });
  expect(lines).toEqual([`Not sent: ${GONE}`]);
  // Asked again on a new connection, then Household restarts: the change waits on, on a fresh card.
  const again = await first.connect();
  void first.slack.request(caller, again, "chat.postMessage", { channel: "C123", text: "Hi again" }, undefined, "gone-2").catch(() => {});
  await waitFor(() => first.store.approvals.list().some((record) => record.state === "pending"));
  const waiting = first.store.approvals.list().find((record) => record.state === "pending")!;
  first.store.approvals.update(waiting.id, ["pending"], { cards: [{ channel: "slack:x", place: "place-1", ref: "card-1", split: false, format: "html", headline: "Send", run: first.service.run, reposts: 0 }] }, Date.now());
  first.stop(); first.store.close(); first.blobs.close();
  lines.length = 0;
  const second = run(dir, { ask: () => new Promise(() => {}), askAgain: async (_caller, _write, place, _signal, hooks) => { hooks.posted({ channel: "slack:x", place: place.place, ref: "card-2", split: false, format: "html", headline: "Send" }); return new Promise(() => {}); }, settled });
  expect(second.claim().kept).toEqual([waiting.id]);
  expect(second.service.adopt(() => undefined)).toEqual([waiting.id]);
  await second.writes.repost([waiting.id]);
  second.slack.disconnect("home", again);
  await waitFor(() => lines.length === 1);
  expect(second.store.approvals.get(waiting.id)).toMatchObject({ state: "cancelled", detail: GONE });
  expect(lines).toEqual([`Not sent: ${GONE}`]);
  expect([first.sends().filter((each) => each.method !== "auth.revoke"), second.sends().filter((each) => each.method !== "auth.revoke")]).toEqual([[], []]);
  second.close();
});

test("connecting the same Slack account again cancels what waits on the connection it replaces, saying so; nothing is sent", async () => {
  const AGAIN = "its Slack account was connected again, so this Slack message was cancelled; nothing was sent. Ask again.";
  const lines: string[] = [];
  const s = run(tempDir(), { ask: () => new Promise(() => {}), settled: (_caller, write) => void lines.push(connectorWriteResult(write, new Date()).line) });
  s.claim();
  const id = await s.connect();
  const call = s.slack.request(caller, id, "chat.postMessage", { channel: "C123", text: "Hi" }, undefined, "again-1");
  const asked = await s.pending();
  const again = await s.connect();
  expect(again).not.toBe(id);
  expect(String(await within(call))).toContain(asSentence(AGAIN));
  expect(s.store.approvals.get(asked.id)).toMatchObject({ state: "cancelled", detail: AGAIN });
  expect(lines).toEqual([`Not sent: ${AGAIN}`]);
  expect(s.sends()).toEqual([]);
  s.close();
});

test("restart: a Slack message being posted when Household stopped may have gone (unknown) and is never posted again", async () => {
  const dir = tempDir();
  const first = run(dir);
  first.claim();
  const id = await first.connect();
  void first.slack.request(caller, id, "chat.postMessage", { channel: "C123", text: "Hi" }, undefined, "p-1").catch(() => {});
  const asked = await first.pending();
  first.answer(() => new Promise(() => {}));
  expect(await first.decide(asked.id)).toEqual({ taken: "approved" });
  await waitFor(() => first.sends().length === 1);
  // The request as its record rebuilds it, with the token added.
  const wire = POST.request(POST.content.parse(JSON.parse(asked.basis!).content), asked.id, []) as { body: string };
  expect(first.sends()[0]!.init!.body).toBe(wire.body);
  first.store.close(); first.blobs.close();
  const second = run(dir);
  expect(second.claim().ended).toEqual([{ id: asked.id, state: "unknown", reason: "executing" }]);
  second.service.adopt(() => undefined);
  expect(await second.decide(asked.id)).toMatchObject({ refused: "not-waiting" });
  expect(second.sends()).toEqual([]);
  second.close();
}, 15_000);

test("a tampered basis or blob of a Slack change is never carried out: cancelled, nothing sent", async () => {
  for (const tamper of ["basis", "blob"] as const) {
    const s = run(tempDir());
    const id = await s.connect();
    const call = s.slack.request(caller, id, "files.upload", { path: "clips/demo.mp4", channel_id: "C123" }, undefined, `t-${tamper}`);
    const asked = await s.pending();
    const db = new Database(join(s.dir, tamper === "basis" ? "household.db" : "approval-blobs.db"));
    if (tamper === "basis") db.run("UPDATE approvals SET basis = replace(basis, 'C123', 'C999') WHERE id = ?", [asked.id]);
    else db.run("UPDATE blobs SET bytes = ? WHERE approval = ?", [new Uint8Array([6, 6, 6]), asked.id]);
    db.close();
    expect(await s.service.decide(asked.id, "approve", { via: "admin", fingerprint: asked.fingerprint })).toEqual({ ended: "cancelled", detail: NOT_WHAT_WAS_SHOWN });
    expect(await within(call)).toBeInstanceOf(Error);
    expect(s.sends()).toEqual([]);
    s.close();
  }
});

test("approved, a Slack change goes only to the account the owner approved for: another workspace or user signed in on its connection cancels it, nothing sent", async () => {
  for (const other of [{ teamId: "T999" }, { userId: "U999" }]) {
    const s = run(tempDir());
    const id = await s.connect();
    const call = s.slack.request(caller, id, "chat.postMessage", { channel: "C123", text: "Hi" }, undefined, "acct");
    const asked = await s.pending();
    s.edit((c) => Object.assign(c, other));
    expect(await s.decide(asked.id)).toMatchObject({ ended: "cancelled", detail: expect.stringContaining("signed in to another account") });
    expect(await within(call)).toBeInstanceOf(Error);
    expect(s.sends()).toEqual([]);
    s.close();
  }
});

test("approved Slack changes end as they did: a refusal Slack names, its rate limit or a 4xx failed (nothing done); a token that can't be had failed, nothing sent; a 5xx, an unreadable answer or an error it does not name may have happened; an upload Slack did not take failed, one whose completion failed may have happened", async () => {
  const scenes: { scene: string; operation: "chat.postMessage" | "files.upload"; answer: Answer; state: "failed" | "unknown"; sent: number }[] = [
    { scene: "named refusal", operation: "chat.postMessage", answer: () => Response.json({ ok: false, error: "channel_not_found" }), state: "failed", sent: 1 },
    { scene: "rate limit", operation: "chat.postMessage", answer: () => new Response(null, { status: 429 }), state: "failed", sent: 1 },
    { scene: "4xx", operation: "chat.postMessage", answer: () => new Response(null, { status: 403 }), state: "failed", sent: 1 },
    { scene: "5xx", operation: "chat.postMessage", answer: () => new Response(null, { status: 502 }), state: "unknown", sent: 1 },
    { scene: "unnamed error", operation: "chat.postMessage", answer: () => Response.json({ ok: false, error: "fatal_error" }), state: "unknown", sent: 1 },
    { scene: "unreadable", operation: "chat.postMessage", answer: () => new Response("<html>"), state: "unknown", sent: 1 },
    { scene: "cut off", operation: "chat.postMessage", answer: () => { throw new TypeError("connection reset"); }, state: "unknown", sent: 1 },
    { scene: "upload url refused", operation: "files.upload", answer: (method) => (method === "files.getUploadURLExternal" ? Response.json({ ok: false, error: "fatal_error" }) : ok(method)), state: "failed", sent: 1 },
    { scene: "bytes refused", operation: "files.upload", answer: (method) => (method === "upload" ? new Response(null, { status: 500 }) : ok(method)), state: "failed", sent: 2 },
    { scene: "completion failed", operation: "files.upload", answer: (method) => (method === "files.completeUploadExternal" ? Response.json({ ok: false, error: "channel_not_found" }) : ok(method)), state: "unknown", sent: 3 },
    { scene: "completion rate limited", operation: "files.upload", answer: (method) => (method === "files.completeUploadExternal" ? new Response(null, { status: 429 }) : ok(method)), state: "failed", sent: 3 },
  ];
  for (const { scene, operation, answer, state, sent } of scenes) {
    const s = run(tempDir());
    const id = await s.connect();
    const call = s.slack.request(caller, id, operation, operation === "files.upload" ? { path: "clips/demo.mp4", channel_id: "C123" } : { channel: "C123", text: "Hi" }, undefined, "c-1");
    void call.catch(() => {});
    const asked = await s.pending();
    s.answer(answer);
    expect(await s.decide(asked.id)).toEqual({ taken: "approved" });
    await waitFor(() => s.store.approvals.get(asked.id)!.state !== "executing");
    const record = s.store.approvals.get(asked.id)!;
    expect({ scene, state: record.state, sent: s.sends().length }).toEqual({ scene, state, sent });
    expect(record.detail).toMatch(state === "failed" ? /Nothing was done\.$/ : /may have happened/);
    // A Slack answer's own words, a signed URL or the token never reach the record.
    expect(JSON.stringify(record)).not.toMatch(/private-signed|xoxp-private-token|<html>|connection reset/);
    s.close();
  }
  // Its token can't be had (a rotating one Slack no longer refreshes): nothing sent; the connection needs connecting again.
  const s = run(tempDir());
  const id = await s.connect();
  void s.slack.request(caller, id, "chat.postMessage", { channel: "C123", text: "Hi" }, undefined, "tok").catch(() => {});
  const asked = await s.pending();
  s.edit((c) => Object.assign(c, { expiresAt: 1, refreshToken: "private-refresh", clientId: "client" }));
  s.answer((method) => (method === "oauth.v2.access" ? Response.json({ ok: false, error: "invalid_refresh_token" }) : ok(method)));
  expect(await s.decide(asked.id)).toEqual({ taken: "approved" });
  await waitFor(() => s.store.approvals.get(asked.id)!.state === "failed");
  expect(s.sends()).toEqual([]);
  expect(s.slack.list("home").connections[0]!.needsReconnect).toBe(true);
  s.close();
});

test("an approved Slack change stopped after its token is fetched and before its request goes out sends nothing: failed", async () => {
  const s = run(tempDir());
  const id = await s.connect();
  void s.slack.request(caller, id, "chat.postMessage", { channel: "C123", text: "Hi" }, undefined, "stop").catch(() => {});
  const asked = await s.pending();
  // Its token is refreshed as it runs; Household stops its Slack connections meanwhile.
  s.edit((c) => Object.assign(c, { expiresAt: 1, refreshToken: "private-refresh", clientId: "client" }));
  const { promise: refreshing, resolve: refresh } = Promise.withResolvers<void>();
  let asking!: () => void;
  const refreshAsked = new Promise<void>((resolve) => { asking = resolve; });
  s.answer(async (method) => {
    if (method !== "oauth.v2.access") return ok(method);
    asking();
    await refreshing;
    return Response.json({ ok: true, token_type: "user", access_token: "xoxp-rotated", refresh_token: "private-refresh-2", expires_in: 3600 });
  });
  expect(await s.decide(asked.id)).toEqual({ taken: "approved" });
  await refreshAsked;
  s.slack.stop();
  refresh();
  await waitFor(() => s.store.approvals.get(asked.id)!.state !== "executing");
  expect(s.store.approvals.get(asked.id)).toMatchObject({ state: "failed", detail: "Nothing was sent to Slack: its bot lost its access, or the change was stopped. Nothing was done." });
  expect(s.calls.map((each) => each.method)).toEqual(["oauth.v2.access"]);
  s.close();
});

test("an approved Slack change whose connection is signed in to another account while its token is refreshed sends nothing: failed", async () => {
  const s = run(tempDir());
  const id = await s.connect();
  void s.slack.request(caller, id, "chat.postMessage", { channel: "C123", text: "Hi" }, undefined, "swap").catch(() => {});
  const asked = await s.pending();
  s.edit((c) => Object.assign(c, { expiresAt: 1, refreshToken: "private-refresh", clientId: "client" }));
  s.answer((method) => {
    if (method !== "oauth.v2.access") return ok(method);
    // Meanwhile the connection was made again, as another user of the workspace.
    s.edit((c) => Object.assign(c, { userId: "U999" }));
    return Response.json({ ok: true, token_type: "user", access_token: "xoxp-rotated", refresh_token: "private-refresh-2", expires_in: 3600 });
  });
  expect(await s.decide(asked.id)).toEqual({ taken: "approved" });
  await waitFor(() => s.store.approvals.get(asked.id)!.state !== "executing");
  expect(s.store.approvals.get(asked.id)).toMatchObject({ state: "failed", detail: "This Slack connection is signed in to another account now. Nothing was done." });
  expect(s.calls.map((each) => each.method)).toEqual(["oauth.v2.access"]);
  s.close();
});

test("the secret scan: no Slack token, refresh token or signed upload URL is kept in any row, key or blob of a Slack change, waiting or ended", async () => {
  const s = run(tempDir());
  const id = await s.connect();
  s.edit((c) => Object.assign(c, { refreshToken: "private-refresh", expiresAt: Date.now() + 3600_000, clientId: "client" }));
  const secrets = s.slack.secretValues();
  expect(secrets.sort()).toEqual(["private-refresh", "xoxp-private-token"]);
  const calls = [
    s.slack.request(caller, id, "files.upload", { path: "clips/demo.mp4", channel_id: "C123" }, undefined, "s1"),
    s.slack.request(caller, id, "chat.postMessage", { channel: "C123", text: "Hi" }, undefined, "s2"),
    s.slack.request(caller, id, "reactions.add", { channel: "C123", timestamp: "1700000000.000100", name: "thumbsup" }, undefined, "s3"),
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
  // The upload's file is a blob: scanned too.
  expect(waiting.count).toBe(1);
  for (const secret of [...secrets, "private-signed"]) expect(waiting.text).not.toContain(secret);
  // Ended: the upload carried out (its signed URL seen), the others withdrawn by their bot.
  const upload = s.store.approvals.list().find((record) => record.operation === "files.upload")!;
  expect(await s.decide(upload.id)).toEqual({ taken: "approved" });
  await waitFor(() => s.store.approvals.get(upload.id)!.state === "done");
  for (const record of s.store.approvals.list().filter((each) => each.state === "pending")) s.writes.cancel(caller, record.id, () => true);
  await Promise.allSettled(calls);
  for (const secret of [...secrets, "private-signed"]) expect(raw().text).not.toContain(secret);
  s.close();
});

test("after a restore, a Slack upload's old card closes from its record alone: exported while it waited (its basis scrubbed), its headline and why; restored from elsewhere, what it asked and why", async () => {
  for (const how of ["exported", "restored"] as const) {
    const dir = tempDir();
    const first = run(dir);
    first.claim();
    const id = await first.connect();
    void first.slack.request(caller, id, "files.upload", { path: "clips/demo.mp4", channel_id: "C123" }, undefined, "x-1").catch(() => {});
    const asked = await first.pending();
    first.stop(); first.store.close(); first.blobs.close();
    if (how === "exported") scrubExportedApprovals(join(dir, "household.db"), Date.now());
    // Restored from another install: the run it was asked in is not the one before.
    else rmSync(join(dir, "approvals.run"));
    const after = run(dir);
    after.claim();
    const ended = after.store.approvals.get(asked.id)!;
    expect([how, ended.state]).toEqual([how, "cancelled"]);
    const closing = oldCardClosing(ended, { headline: "Share a file on Slack?", format: "html" }, [(each) => after.writes.closing(each, "UTC")], after.service.run, Date.now(), "UTC");
    if (how === "exported") {
      // Nothing of what it showed is left: its headline and its reason only; nor a preview on the admin's Approvals.
      expect(closing).toEqual({ text: `<b>Share a file on Slack?</b>\n\n${EXPORTED_DETAIL}`, line: EXPORTED_DETAIL });
      expect(after.writes.previewOf(ended)).toBeUndefined();
    } else {
      expect(closing.line).toBe("Not sent: Restored from a backup or another install; nothing was done.");
      expect(closing.text).toContain("demo.mp4");
    }
    after.close();
  }
});
