// The step-2 gate (p2-design.md, P2.9): changes waiting for the owner's approval kept across restarts, through the
// fixture's daemon (household-fixture.ts) and its real chat over a fake messenger, each connector's outside end faked
// at its transport (Google's and Slack's fetchers, the SMTP submission). What the outside receives is checked byte for
// byte against what its approval pinned, and that it receives it once: never again after a restart, a connector or
// messenger gone and back, or a press on any card from before.
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import type { DashboardLink, StatusReport } from "../../src/app/daemon";
import { connector, connectorKinds, type ConnectorKind, type ConnectorOptions } from "../../src/app/connectors";
import { GoogleConnectors } from "../../src/app/google-connectors";
import { googleConnectorRoutes } from "../../src/app/google-connector-routes";
import { googleConnectorTools } from "../../src/app/google-connector-tools";
import { MailConnectors } from "../../src/app/mail-connectors";
import { mailConnectorRoutes } from "../../src/app/mail-connector-routes";
import { mailConnectorTools } from "../../src/app/mail-connector-tools";
import { SlackConnectors } from "../../src/app/slack-connectors";
import { slackConnectorRoutes } from "../../src/app/slack-connector-routes";
import { slackConnectorTools } from "../../src/app/slack-connector-tools";
import { mailConnectionSchema } from "../../src/core/mail-connectors";
import { SLACK_READ_SCOPES, SLACK_WRITE_SCOPES } from "../../src/core/slack-connectors";
import { callControl } from "../../src/infra/control-socket";
import type { StoredApproval } from "../../src/infra/approval-store";
import type { GoogleFetch } from "../../src/infra/google/client";
import { boundaryOf } from "../../src/infra/google/operations";
import { mailDriver, type MailDriver } from "../../src/infra/mail/client";
import { MAIL_APPROVAL_OPERATIONS, type MailSendWire } from "../../src/infra/mail/operations";
import type { SlackFetch } from "../../src/infra/slack/client";
import { waitFor } from "../helpers";
import { GOOGLE_SAMPLES, sampleSeed, SLACK_WRITE_SAMPLES } from "../infra/connector-operation-samples";
import pinned from "../infra/fixtures/approval-requests.json";
import { FIXTURE, FIXTURE_CONNECTION, householdFixture, type HouseholdFixture } from "./household-fixture";

const GOOGLE = "house.connectors.google.v1";
const ACCESS = "fake-access-token";
const SLACK_TOKEN = "xoxp-fake-gate-token";
/** Every wait is bounded: a daemon that never gets there fails the test, never hangs it. */
const WAIT = 5000;

/** What a fake outside end received: each request as it went, in order. */
interface Received { url: string; method?: string; headers: unknown; body: unknown }

/** The fixture's Google connection made writable, asking first, its Gmail too; its token good for a day (no refresh). */
function gmailWritable(f: HouseholdFixture) {
  f.read((store) => {
    const [c] = JSON.parse(store.get(GOOGLE)!) as Record<string, unknown>[];
    store.set(GOOGLE, JSON.stringify([{ ...c, services: ["calendar", "gmail"], writable: ["gmail"], writePolicy: "approval", accessToken: ACCESS, expiresAt: Date.now() + 86_400_000 }]));
  });
}

/** The real kinds of connector, Google's over a fetcher that records every request it is given in `received`. */
function withGoogle(received: Received[]) {
  const fetcher: GoogleFetch = async (url, init) => {
    received.push({ url: String(url), method: init?.method, headers: init?.headers, body: init?.body });
    return Response.json({ id: "m-1", threadId: "th-1", labelIds: ["SENT"] });
  };
  return (options: ConnectorOptions): ConnectorKind[] => connectorKinds(options).map((kind) => kind.provider !== "google" ? kind : {
    ...kind,
    build: (gate) => connector(new GoogleConnectors(options.store, { client: { id: "client-id", secret: "client-secret" }, fetcher, writes: options.writes, files: options.files(), incarnation: options.incarnation, gate, bindings: options.bindings }), googleConnectorRoutes, googleConnectorTools),
  });
}

/** The bot's MCP call, as its VM makes it: never awaited (it waits for the owner); its answer kept once it comes. */
function botCalls(f: HouseholdFixture, name: string, args: Record<string, unknown>) {
  const answer: { text?: string } = {};
  void f.mcp(FIXTURE.bot, { method: "tools/call", params: { name, arguments: args } }).then((reply) => { answer.text = reply.result?.content?.[0]?.text ?? reply.error?.message; }, (error: Error) => { answer.text = error.message; });
  return answer;
}

/** The pinned request of Gmail's sample `index`, its multipart boundaries drawn from `seed` instead of the sample's. */
function pinnedGmailSend(index: number, seed: string) {
  const pin = pinned[`connector:google/gmail.messages.send@1#${index}` as keyof typeof pinned] as { method: string; url: string; headers: Record<string, string>; body: string };
  const body = JSON.parse(pin.body) as { raw: string };
  let raw = Buffer.from(body.raw, "base64url").toString("latin1");
  for (let n = 0; n < 4; n++) raw = raw.replaceAll(boundaryOf(sampleSeed("gmail.messages.send", index), n), boundaryOf(seed, n));
  return { url: pin.url, method: pin.method, headers: { ...pin.headers, authorization: `Bearer ${ACCESS}` }, body: JSON.stringify({ ...body, raw: Buffer.from(raw, "latin1").toString("base64url") }) };
}

const records = (f: HouseholdFixture) => f.read((store) => store.approvals.list());
const record = (f: HouseholdFixture, id: string) => f.read((store) => store.approvals.get(id)!);
const running = async (f: HouseholdFixture) => (await callControl<StatusReport>(f.paths.socket, "/status"))!.state;
/** The admin's view of an approval. */
const view = async (f: HouseholdFixture, id: string) => (await f.api("GET", `/api/approvals/${id}`))!.body as { state: string; checking?: true; fingerprint: string };
/** Waits (bounded) until the start has checked what waited from the run before: then it is decidable. */
async function checked(f: HouseholdFixture, id: string) {
  const deadline = Date.now() + WAIT;
  while ((await view(f, id)).checking && Date.now() < deadline) await Bun.sleep(20);
  expect((await view(f, id)).checking).toBeUndefined();
}
/**
 * The owner's decision in the web admin's Approvals, on the fingerprint it shows: signed in as `house dashboard`'s link
 * signs a browser in. Its answer's status and body.
 */
async function decideInAdmin(f: HouseholdFixture, id: string, decision: "approve" | "deny" = "approve") {
  const dashboard = await callControl<DashboardLink>(f.paths.socket, "/dashboard");
  if (!dashboard || !("url" in dashboard)) throw new Error("the web admin is off");
  const origin = new URL(dashboard.url).origin;
  const cookie = (await fetch(dashboard.url, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
  const page = await (await fetch(`${origin}/api/approvals/${id}`, { headers: { cookie } })).json() as { fingerprint: string };
  const answer = await fetch(`${origin}/api/approvals/${id}/decision`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ decision, fingerprint: page.fingerprint }) });
  return { status: answer.status, body: await answer.json() as unknown };
}
/**
 * A press on a card from a run before while its change still waits (sent before the card was closed, or from a view of
 * it not updated yet): told where to answer now (`line`, its closing line), each time; nothing decided, nothing posted,
 * nothing goes to the bot.
 */
async function pressedStale(f: HouseholdFixture, ref: string, id: string, line = "Household restarted: answer the new card below") {
  const calls = f.channel!.calls.length, execs = f.runtime.execs.length;
  for (const [index, label] of [[0, "Send"], [1, "Don't send"]] as const) expect(await f.channel!.press(ref, index, label)).toBe(line);
  expect(f.channel!.calls.slice(calls)).toEqual([]);
  expect(record(f, id).state).toBe("pending");
  expect(f.runtime.execs.slice(execs).filter((exec) => exec.includes("fake-send"))).toEqual([]);
}
/** The text of the card the chat holds as `ref` now: its last replacement, else as it was posted. */
const shown = (f: HouseholdFixture, ref: string) => f.channel!.replaced.filter((each) => each.ref === ref).at(-1)?.text;

test("Gmail across a restart, through the real chat: the old card closed, a fresh one where it was; one press sends the pinned request (its boundaries from the record's id) byte for byte, once; no press on any card from before sends it again", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  gmailWritable(f);
  const received: Received[] = [];
  const kinds = withGoogle(received);
  let daemon = await f.start({ connectorKinds: kinds });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    const call = botCalls(f, "household_connectors_google_request", { connection: FIXTURE_CONNECTION, operation: "gmail.messages.send", clientRequestId: "gate-gmail-1", params: GOOGLE_SAMPLES["gmail.messages.send"][1] });
    await waitFor(() => records(f).some((each) => each.state === "pending" && each.cards.length === 1), WAIT);
    const [asked] = records(f);
    const first = asked!.cards[0]!;
    const card = f.channel!.calls.at(-1)!;
    expect(card).toStartWith("notice 🤖 Sibling: <b>Send an email to Ann Example &lt;ann@example.test&gt;, &quot;Bob, Jr.&quot; &lt;bob@example.test&gt;?</b>");
    expect(card).toEndWith("{Send}{Don't send}");
    expect(first).toMatchObject({ ref: `post-${f.channel!.calls.length}`, place: `pet:${FIXTURE.bot}@telegram-private:1`, run: asked!.run });

    // Stopped with it waiting: it stays waiting, and its bot is told so.
    await daemon.stop();
    expect(record(f, asked!.id).state).toBe("pending");
    await waitFor(() => call.text !== undefined, WAIT);
    expect(call.text).toBe(`Household is stopping; your request is still waiting for approval (${asked!.id}).`);
    const before = f.channel!.calls.length;

    // The next run keeps it (the sweep found its bot as it was); its old card is closed pointing to a fresh one, posted
    // exactly where the old one was, showing the same.
    daemon = await f.start({ connectorKinds: kinds });
    await waitFor(() => record(f, asked!.id).cards.length === 2 && record(f, asked!.id).cards[0]!.closed === true, WAIT);
    await checked(f, asked!.id);
    const kept = record(f, asked!.id);
    expect(kept.state).toBe("pending");
    const fresh = kept.cards[1]!;
    expect(fresh).toMatchObject({ channel: first.channel, place: first.place, reposts: 1, run: kept.run });
    expect(fresh.run).not.toBe(first.run);
    expect(Number(fresh.ref.slice("post-".length))).toBeGreaterThan(before);
    expect(f.channel!.calls[Number(fresh.ref.slice("post-".length)) - 1]).toBe(card);
    expect(shown(f, first.ref)).toEndWith("Household restarted: answer the new card below");
    await pressedStale(f, first.ref, asked!.id);
    expect(received).toEqual([]);

    // One press: sent once, the pinned request byte for byte, its boundaries drawn from the record's id.
    await f.channel!.press(fresh.ref, 0, "Send");
    await waitFor(() => record(f, asked!.id).state === "done", WAIT);
    const expected = pinnedGmailSend(1, asked!.id);
    expect(received).toEqual([expected]);
    expect(received[0]!.body).toBe(expected.body);
    expect(Buffer.from((JSON.parse(received[0]!.body as string) as { raw: string }).raw, "base64url").toString("latin1")).toContain(`boundary="${boundaryOf(asked!.id, 0)}"`);
    expect(record(f, asked!.id).decidedBy).toMatchObject({ via: "chat" });

    // Presses again, on the old card and on the fresh one: nothing more is sent.
    for (const ref of [first.ref, fresh.ref]) expect(await f.channel!.press(ref, 0, "Send")).toBe("Already answered");
    await Bun.sleep(100);
    expect(received).toHaveLength(1);

    // And after another restart, on both cards (now both from runs before): nothing moves, nothing is sent.
    await daemon.stop();
    daemon = await f.start({ connectorKinds: kinds });
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    for (const ref of [first.ref, fresh.ref]) expect(await f.channel!.press(ref, 0, "Send")).toBe("Already answered");
    await Bun.sleep(100);
    expect([record(f, asked!.id).state, received.length]).toEqual(["done", 1]);
  } finally { await daemon.stop(); }
}, 30_000);

const SEND_EMAIL = MAIL_APPROVAL_OPERATIONS.find((each) => each.id === "messages.send")!;
const endpoint = { host: "127.0.0.1", port: 1143, security: "starttls", username: "owner@example.com", password: "fake-mail-password" };
const MAIL = { title: "Mail", email: "owner@example.com", displayName: "Owner", imap: endpoint, smtp: { ...endpoint, port: 1025, password: "fake-smtp-password" }, sendPolicy: "approval", sentFolder: "Sent", pets: [FIXTURE.bot] };

/**
 * The real kinds of connector, Email's over a transport that composes with the real driver (its MIME as it would go)
 * and takes the submission as a fake SMTP server would (each in `submitted`); its bots' outbox is `outbox`.
 */
function withMail(submitted: { raw: string; recipients: string[] }[], outbox: Map<string, string>) {
  const driver: MailDriver = async (config, operation, params, signal) => {
    if (operation === "compose") return mailDriver(config, operation, params, signal);
    if (operation === "send") { submitted.push(structuredClone(params) as { raw: string; recipients: string[] }); return { delivery: "sent" }; }
    return { done: true };
  };
  const files = { read: async (_caller: unknown, path: string) => Buffer.from(outbox.get(path) ?? ""), save: async () => "" };
  return (options: ConnectorOptions): ConnectorKind[] => connectorKinds(options).map((kind) => kind.provider !== "mail" ? kind : {
    ...kind,
    build: (gate) => connector(new MailConnectors(options.store, { files, driver, approval: options.mailApproval, writes: options.writes, incarnation: options.incarnation, gate, bindings: options.bindings }), mailConnectorRoutes, mailConnectorTools),
  });
}

test("an email across a restart, through the real chat: a fresh card where the first was; one press submits the MIME composed from its record (its id the seed, its file as asked) to SMTP, once; no press on any card from before sends it again", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const submitted: { raw: string; recipients: string[] }[] = [];
  const outbox = new Map([["out/invoice.txt", "invoice bytes"]]);
  const kinds = withMail(submitted, outbox);
  let daemon = await f.start({ connectorKinds: kinds });
  try {
    const saved = await f.api("POST", `/api/houses/${FIXTURE.house}/connectors/mail`, MAIL);
    expect(saved!.status).toBe(200);
    const connection = (saved!.body as { id: string }).id;
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    const call = botCalls(f, "household_connectors_mail_send_message", { connection, clientRequestId: "gate-mail-1", to: ["ann@example.test"], cc: ["cat@example.test"], bcc: ["hid@example.test"], subject: "Invoice", text: "Here it is.", attachments: [{ path: "out/invoice.txt", filename: "invoice.txt", contentType: "text/plain" }] });
    await waitFor(() => records(f).some((each) => each.state === "pending" && each.cards.length === 1), WAIT);
    const [asked] = records(f);
    const first = asked!.cards[0]!;
    const card = f.channel!.calls.at(-1)!;
    expect(card).toStartWith("notice 🤖 Sibling: <b>Send an email to ann@example.test?</b>");
    expect(card).toContain("invoice.txt");
    expect(card).toEndWith("{Send}{Don't send}");
    // The file changed after it was asked: what goes is what the owner was shown.
    outbox.set("out/invoice.txt", "changed bytes");

    await daemon.stop();
    expect(record(f, asked!.id).state).toBe("pending");
    await waitFor(() => call.text !== undefined, WAIT);
    expect(call.text).toBe(`Household is stopping; your request is still waiting for approval (${asked!.id}).`);
    const before = f.channel!.calls.length;

    daemon = await f.start({ connectorKinds: kinds });
    await waitFor(() => record(f, asked!.id).cards.length === 2 && record(f, asked!.id).cards[0]!.closed === true, WAIT);
    await checked(f, asked!.id);
    const kept = record(f, asked!.id);
    const fresh = kept.cards[1]!;
    expect(kept.state).toBe("pending");
    expect(fresh).toMatchObject({ channel: first.channel, place: first.place, reposts: 1, run: kept.run });
    expect(Number(fresh.ref.slice("post-".length))).toBeGreaterThan(before);
    expect(f.channel!.calls[Number(fresh.ref.slice("post-".length)) - 1]).toBe(card);
    expect(shown(f, first.ref)).toEndWith("Household restarted: answer the new card below");
    await pressedStale(f, first.ref, asked!.id);
    expect(submitted).toEqual([]);

    await f.channel!.press(fresh.ref, 0, "Send");
    await waitFor(() => record(f, asked!.id).state === "done", WAIT);
    // What SMTP got: the MIME the real driver composes from what the bot asked (built here from its arguments, never
    // read back from the record), as the connection's sender, dated when it was asked, seeded by its id; once.
    const content = SEND_EMAIL.content.parse({ to: ["ann@example.test"], cc: ["cat@example.test"], bcc: ["hid@example.test"], subject: "Invoice", text: "Here it is.", from: "owner@example.com", displayName: "Owner", messageId: `<${asked!.id}@household.local>`, date: new Date(asked!.createdAt).toUTCString() });
    expect(SEND_EMAIL.content.parse((JSON.parse(record(f, asked!.id).basis!) as { content: unknown }).content)).toEqual(content);
    const bytes = Buffer.from("invoice bytes");
    const wire = SEND_EMAIL.request(content, asked!.id, [{ name: "invoice.txt", type: "text/plain", size: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), bytes }]) as MailSendWire;
    const composed = await mailDriver(mailConnectionSchema.parse(MAIL), "compose", wire.compose) as { raw: string };
    expect(submitted).toEqual([{ raw: composed.raw, recipients: ["ann@example.test", "cat@example.test", "hid@example.test"] }]);
    const mime = Buffer.from(submitted[0]!.raw, "base64").toString("latin1");
    expect(mime).toMatch(/^Subject: Invoice\r$/m);
    expect(mime).toMatch(/^From: Owner <owner@example\.com>\r$/m);
    expect(mime).toContain(`boundary="${boundaryOf(asked!.id, 0)}"`);
    expect(mime).toContain(`Message-ID: <${asked!.id}@household.local>`);
    // Its text as asked (quoted-printable of plain ASCII is the text itself), its file under the name asked, as it was.
    expect(mime).toContain('Content-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nHere it is.\r\n');
    expect(mime).toContain(`Content-Disposition: attachment; filename="invoice.txt"\r\nMIME-Version: 1.0\r\n\r\n${Buffer.from("invoice bytes").toString("base64")}\r\n`);
    expect(mime).not.toContain("hid@example.test");

    for (const ref of [first.ref, fresh.ref]) expect(await f.channel!.press(ref, 0, "Send")).toBe("Already answered");
    await daemon.stop();
    daemon = await f.start({ connectorKinds: kinds });
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    for (const ref of [first.ref, fresh.ref]) expect(await f.channel!.press(ref, 0, "Send")).toBe("Already answered");
    await Bun.sleep(100);
    expect([record(f, asked!.id).state, submitted.length]).toEqual(["done", 1]);
  } finally { await daemon.stop(); }
}, 30_000);

/** The real kinds of connector, Slack's over a fetcher that answers its token's check and records the rest in `received`. */
function withSlack(received: Received[]) {
  const fetcher: SlackFetch = async (url, init) => {
    if (new URL(url).pathname === "/api/auth.test") return Response.json({ ok: true, team_id: "T123", team: "Personal", user_id: "U123", user: "owner" }, { headers: { "x-oauth-scopes": [...SLACK_READ_SCOPES, ...SLACK_WRITE_SCOPES].join(",") } });
    received.push({ url: String(url), method: init?.method, headers: init?.headers, body: init?.body });
    return Response.json({ ok: true, channel: "C123", ts: "1700000000.000200" });
  };
  return (options: ConnectorOptions): ConnectorKind[] => connectorKinds(options).map((kind) => kind.provider !== "slack" ? kind : {
    ...kind,
    build: (gate) => connector(new SlackConnectors(options.store, { fetcher, files: options.files(), writes: options.writes, incarnation: options.incarnation, gate, bindings: options.bindings }), slackConnectorRoutes, slackConnectorTools),
  });
}

test("a Slack message across a restart, through the real chat: a fresh card where the first was; one press posts the pinned request byte for byte, once; no press on any card from before posts it again", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const received: Received[] = [];
  const kinds = withSlack(received);
  let daemon = await f.start({ connectorKinds: kinds });
  try {
    const connected = await f.api("POST", `/api/houses/${FIXTURE.house}/connectors/slack/connect`, { token: SLACK_TOKEN, pets: [FIXTURE.bot], writePolicy: "approval" });
    expect(connected!.status).toBe(200);
    const connection = (connected!.body as { id: string }).id;
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    const call = botCalls(f, "household_connectors_slack_request", { connection, operation: "chat.postMessage", clientRequestId: "gate-slack-1", params: SLACK_WRITE_SAMPLES["chat.postMessage"]![1] });
    await waitFor(() => records(f).some((each) => each.state === "pending" && each.cards.length === 1), WAIT);
    const [asked] = records(f);
    const first = asked!.cards[0]!;
    const card = f.channel!.calls.at(-1)!;
    expect(card).toEndWith("{Send}{Don't send}");

    await daemon.stop();
    await waitFor(() => call.text !== undefined, WAIT);
    expect(call.text).toBe(`Household is stopping; your request is still waiting for approval (${asked!.id}).`);
    const before = f.channel!.calls.length;

    daemon = await f.start({ connectorKinds: kinds });
    await waitFor(() => record(f, asked!.id).cards.length === 2 && record(f, asked!.id).cards[0]!.closed === true, WAIT);
    await checked(f, asked!.id);
    const fresh = record(f, asked!.id).cards[1]!;
    expect(fresh).toMatchObject({ channel: first.channel, place: first.place, reposts: 1 });
    expect(Number(fresh.ref.slice("post-".length))).toBeGreaterThan(before);
    expect(f.channel!.calls[Number(fresh.ref.slice("post-".length)) - 1]).toBe(card);
    expect(shown(f, first.ref)).toEndWith("Household restarted: answer the new card below");
    await pressedStale(f, first.ref, asked!.id);
    expect(received).toEqual([]);

    await f.channel!.press(fresh.ref, 0, "Send");
    await waitFor(() => record(f, asked!.id).state === "done", WAIT);
    const pin = pinned["connector:slack/chat.postMessage@1#1"];
    expect(received).toEqual([{ url: pin.url, method: pin.method, headers: { ...pin.headers, authorization: `Bearer ${SLACK_TOKEN}` }, body: pin.body }]);
    expect(received[0]!.body).toBe(pin.body);

    for (const ref of [first.ref, fresh.ref]) expect(await f.channel!.press(ref, 0, "Send")).toBe("Already answered");
    await daemon.stop();
    daemon = await f.start({ connectorKinds: kinds });
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    for (const ref of [first.ref, fresh.ref]) expect(await f.channel!.press(ref, 0, "Send")).toBe("Already answered");
    await Bun.sleep(100);
    expect([record(f, asked!.id).state, received.length]).toEqual(["done", 1]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a Slack change whose connection was disconnected while Household was stopped is cancelled at the start, saying so: its card closed with why, no fresh card, nothing posted", async () => {
  // Its basis' preview read at the start: a message, said as one.
  const GONE = "its Slack account was disconnected, so this Slack message was cancelled; nothing was sent.";
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const received: Received[] = [];
  const kinds = withSlack(received);
  let daemon = await f.start({ connectorKinds: kinds });
  try {
    const connected = await f.api("POST", `/api/houses/${FIXTURE.house}/connectors/slack/connect`, { token: SLACK_TOKEN, pets: [FIXTURE.bot], writePolicy: "approval" });
    const connection = (connected!.body as { id: string }).id;
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    void botCalls(f, "household_connectors_slack_request", { connection, operation: "chat.postMessage", clientRequestId: "gate-slack-gone", params: SLACK_WRITE_SAMPLES["chat.postMessage"]![1] });
    await waitFor(() => records(f).some((each) => each.state === "pending" && each.cards.length === 1), WAIT);
    const [asked] = records(f);
    const first = asked!.cards[0]!;
    await daemon.stop();
    // Its connection dropped from the store while Household is stopped.
    f.read((store) => store.set("house.connectors.slack.v1", JSON.stringify((JSON.parse(store.get("house.connectors.slack.v1")!) as { id: string }[]).filter((each) => each.id !== connection))));
    const before = f.channel!.calls.length;
    daemon = await f.start({ connectorKinds: kinds });
    await waitFor(() => record(f, asked!.id).cards[0]!.closed === true, WAIT);
    expect(record(f, asked!.id)).toMatchObject({ state: "cancelled", detail: GONE });
    expect(record(f, asked!.id).cards).toHaveLength(1);
    expect(shown(f, first.ref)).toEndWith(`Not sent: ${GONE}`);
    await Bun.sleep(100);
    expect(f.channel!.calls.slice(before).filter((each) => each.includes("{Send}"))).toEqual([]);
    expect(await f.channel!.press(first.ref, 0, "Send")).toBe("No longer waiting");
    expect(received).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

/**
 * The workspace's every channel of a kind this build has no messenger for (B11), as a build without the messenger
 * plugins would see it (the registry of kinds is the build's: a kind no build knows stands in for one taken out), or
 * back as it was.
 */
function messengers(f: HouseholdFixture, present: boolean) {
  const config = readFileSync(f.paths.configFile, "utf8");
  const [from, to] = present ? ["- kind: matrix-room\n", "- kind: telegram-private\n"] : ["- kind: telegram-private\n", "- kind: matrix-room\n"];
  expect(config).toContain(from);
  writeFileSync(f.paths.configFile, config.replace(from, to));
}

test("the gate: with every messenger kind gone the daemon runs, and a change waiting is decided in the admin and made once; its connector gone at a restart cancels the other, back it stays cancelled; no card from before, closed or still in the chat, does anything", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  gmailWritable(f);
  const received: Received[] = [];
  const withIt = withGoogle(received);
  const without = (options: ConnectorOptions) => withIt(options).filter((kind) => kind.provider !== "google");
  // An earlier run: the bot asks for two emails, each card put to the owner in its chat.
  let daemon = await f.start({ connectorKinds: withIt });
  let a: StoredApproval, b: StoredApproval;
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    botCalls(f, "household_connectors_google_request", { connection: FIXTURE_CONNECTION, operation: "gmail.messages.send", clientRequestId: "gate-a", params: GOOGLE_SAMPLES["gmail.messages.send"][1] });
    await waitFor(() => records(f).filter((each) => each.state === "pending" && each.cards.length === 1).length === 1, WAIT);
    botCalls(f, "household_connectors_google_request", { connection: FIXTURE_CONNECTION, operation: "gmail.messages.send", clientRequestId: "gate-b", params: GOOGLE_SAMPLES["gmail.messages.send"][0] });
    await waitFor(() => records(f).filter((each) => each.state === "pending" && each.cards.length === 1).length === 2, WAIT);
    [a, b] = records(f).sort((x, y) => x.createdAt - y.createdAt) as [StoredApproval, StoredApproval];
    expect(JSON.parse(a.basis!).content.subject).toBe(GOOGLE_SAMPLES["gmail.messages.send"][1]!.subject);
  } finally { await daemon.stop(); }
  const cards = [a.cards[0]!.ref, b.cards[0]!.ref];

  // No messenger: the daemon runs; both wait, decidable in the admin once checked (no fresh card: nowhere to post one).
  messengers(f, false);
  const posted = f.channel!.calls.length;
  daemon = await f.start({ connectorKinds: withIt });
  try {
    expect(await running(f)).toBe("running");
    for (const id of [a.id, b.id]) await checked(f, id);
    expect([record(f, a.id).state, record(f, b.id).state]).toEqual(["pending", "pending"]);
    const decided = await decideInAdmin(f, a.id);
    expect(decided!.status).toBe(200);
    await waitFor(() => record(f, a.id).state === "done", WAIT);
    expect(record(f, a.id).decidedBy).toMatchObject({ via: "admin" });
    expect(received).toEqual([pinnedGmailSend(1, a.id)]);
    // Its cards untouched: the chat is not there to write to.
    expect(record(f, a.id).cards.map((card) => ({ ref: card.ref, closed: card.closed ?? false }))).toEqual([{ ref: cards[0]!, closed: false }]);
    expect(f.channel!.calls.length).toBe(posted);
  } finally { await daemon.stop(); }

  // Google gone at a start, the messengers still gone: the daemon runs, the change still waiting is cancelled.
  daemon = await f.start({ connectorKinds: without });
  try {
    expect(await running(f)).toBe("running");
    expect(record(f, b.id)).toMatchObject({ state: "cancelled", endReason: "no-provider", detail: "Google is not available, so this change was cancelled; nothing was done." });
    expect(record(f, a.id).state).toBe("done");
  } finally { await daemon.stop(); }

  // Everything back: nothing revives it, the admin is refused, and the old cards (closed now, saying how each ended)
  // do nothing when pressed: nothing is sent again.
  messengers(f, true);
  daemon = await f.start({ connectorKinds: withIt });
  try {
    expect(await running(f)).toBe("running");
    await waitFor(() => record(f, a.id).cards[0]!.closed === true && record(f, b.id).cards[0]!.closed === true, WAIT);
    expect(shown(f, cards[0]!)).toMatch(/\n\nSent ✓ \d\d:\d\d · decided in the admin$/);
    expect(shown(f, cards[1]!)).toEndWith("\n\nNot sent: Google is not available, so this change was cancelled; nothing was done.");
    expect(record(f, b.id).state).toBe("cancelled");
    const refused = await decideInAdmin(f, b.id);
    expect(refused!.status).toBe(409);
    for (const [ref, answer] of [[cards[0]!, "Already decided in the admin"], [cards[1]!, "No longer waiting"]] as const) {
      expect(await f.channel!.press(ref, 0, "Send")).toBe(answer);
      expect(await f.channel!.press(ref, 1, "Don't send")).toBe(answer);
    }
    await Bun.sleep(100);
    expect([record(f, a.id).state, record(f, b.id).state]).toEqual(["done", "cancelled"]);
    expect(received).toEqual([pinnedGmailSend(1, a.id)]);
  } finally { await daemon.stop(); }
}, 60_000);

test("every messenger kind gone at a reload cancels nothing: the change waits on, its bot's call too; decided in the admin it is made once and its bot told; the messengers back, its card says so, and a press on it does nothing", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  gmailWritable(f);
  const received: Received[] = [];
  const daemon = await f.start({ connectorKinds: withGoogle(received) });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    const call = botCalls(f, "household_connectors_google_request", { connection: FIXTURE_CONNECTION, operation: "gmail.messages.send", clientRequestId: "gate-reload", params: GOOGLE_SAMPLES["gmail.messages.send"][1] });
    await waitFor(() => records(f).some((each) => each.state === "pending" && each.cards.length === 1), WAIT);
    const [asked] = records(f);
    const ref = asked!.cards[0]!.ref;

    messengers(f, false);
    expect((await f.reload() as StatusReport).channelsUnavailable).toMatchObject([{ house: FIXTURE.house, kind: "matrix-room" }]);
    expect(await running(f)).toBe("running");
    await Bun.sleep(100);
    expect([record(f, asked!.id).state, call.text, received]).toEqual(["pending", undefined, []]);

    expect(await decideInAdmin(f, asked!.id)).toMatchObject({ status: 200 });
    await waitFor(() => record(f, asked!.id).state === "done" && call.text !== undefined, WAIT);
    expect(received).toEqual([pinnedGmailSend(1, asked!.id)]);
    expect(JSON.parse(call.text!)).toMatchObject({ trust: "external", data: { id: "m-1" } });

    messengers(f, true);
    await f.reload();
    await waitFor(() => shown(f, ref) !== undefined, WAIT);
    expect(shown(f, ref)).toMatch(/\n\nSent ✓ \d\d:\d\d · decided in the admin$/);
    expect(await f.channel!.press(ref, 0, "Send")).toBe("Already decided in the admin");
    await Bun.sleep(100);
    expect([record(f, asked!.id).state, received.length]).toEqual(["done", 1]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a fresh card still waiting as Household stops is left for the next run, which closes it as any card from before: never «the request closed»; past the last fresh card the owner is pointed to the admin, where it is made once", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  gmailWritable(f);
  const received: Received[] = [];
  const kinds = withGoogle(received);
  let daemon = await f.start({ connectorKinds: kinds });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    botCalls(f, "household_connectors_google_request", { connection: FIXTURE_CONNECTION, operation: "gmail.messages.send", clientRequestId: "gate-fresh", params: GOOGLE_SAMPLES["gmail.messages.send"][0] });
    await waitFor(() => records(f).some((each) => each.state === "pending" && each.cards.length === 1), WAIT);
    const [asked] = records(f);
    // Three restarts, a fresh card each (the most there are), none answered.
    for (const cards of [2, 3, 4]) {
      await daemon.stop();
      expect(record(f, asked!.id).cards.map((card) => card.closed ?? false)).toEqual(Array.from({ length: cards - 1 }, (_, i) => i < cards - 2));
      daemon = await f.start({ connectorKinds: kinds });
      await waitFor(() => record(f, asked!.id).cards.length === cards && record(f, asked!.id).cards.slice(0, -1).every((card) => card.closed === true), WAIT);
      await checked(f, asked!.id);
    }
    // One more: no fresh card; the last one says to decide in the admin.
    await daemon.stop();
    daemon = await f.start({ connectorKinds: kinds });
    await checked(f, asked!.id);
    await waitFor(() => record(f, asked!.id).cards.every((card) => card.closed === true), WAIT);
    const cards = record(f, asked!.id).cards;
    expect(cards.map((card) => card.reposts)).toEqual([0, 1, 2, 3]);
    expect(cards.map((card) => shown(f, card.ref)!.split("\n").at(-1))).toEqual([
      "Household restarted: answer the new card below", "Household restarted: answer the new card below", "Household restarted: answer the new card below", "Household restarted: decide in the admin (Approvals)",
    ]);
    for (const card of cards) await pressedStale(f, card.ref, asked!.id, "Household restarted: decide in the admin (Approvals)");
    expect(received).toEqual([]);
    expect(await decideInAdmin(f, asked!.id)).toMatchObject({ status: 200 });
    await waitFor(() => record(f, asked!.id).state === "done", WAIT);
    expect(received).toEqual([pinnedGmailSend(0, asked!.id)]);
  } finally { await daemon.stop(); }
}, 30_000);
