import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runConnectors } from "../../src/cli/connectors";
import type { DashboardLink } from "../../src/app/daemon";
import type { ConnectorBindingStore } from "../../src/infra/connector-binding-store";
import { callControl } from "../../src/infra/control-socket";
import type { PluginContext } from "../../src/core/plugin";
import { waitFor } from "../helpers";
import { LedgerService, ledgerBundled, type LedgerOptions } from "../plugins/fixture-connector";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * The step-4 gate's connector rows (p4-design.md §11), as P4.5 brings them: "Connect flows", through core's frame over
 * a fixture connector plugin (Ledger), from the admin (a signed-in browser) and the CLI (the control socket). P4.11b
 * adds the rows of the moved connectors to this file.
 */

const WAIT = 5_000;
const at = `/api/houses/${FIXTURE.house}/connectors/ledger`;

/** The daemon with Ledger on, and a browser signed in to its admin (`house dashboard`'s link). */
async function started(service: LedgerService, options: LedgerOptions = {}) {
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [ledgerBundled(service, options)], timeouts: { devicePoll: 50 } } });
  await waitFor(() => f.lines.some((line) => line.includes("plugin Ledger plugin (ledger 1.0.0) is on")), WAIT);
  const signin = await browser(f);
  return { f, daemon, ...signin };
}

async function browser(f: HouseholdFixture) {
  const dashboard = await callControl<DashboardLink>(f.paths.socket, "/dashboard");
  if (!dashboard || !("url" in dashboard)) throw new Error("the web admin is off");
  const origin = new URL(dashboard.url).origin;
  const cookie = (await fetch(dashboard.url, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
  const admin = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(`${origin}${path}`, { method, redirect: "manual", headers: { cookie, origin, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, headers: response.headers, text, json: json as Record<string, any> };
  };
  return { origin, cookie, admin };
}

const bindings = (f: HouseholdFixture) => f.read((store) => (store.connectorBindings as ConnectorBindingStore).list("ledger"));
const cookieOf = (headers: Headers) => headers.get("set-cookie")?.split(";")[0];

test("Connect flows: OAuth in the admin; a callback without the session or the sign-in's cookie, with a wrong or a replayed state, refused", async () => {
  const service = new LedgerService();
  const { f, daemon, origin, admin } = await started(service);
  try {
    const begun = await admin("POST", `${at}/flows`, { flow: "oauth", fields: { books: ["main"] }, pets: [FIXTURE.bot], writePolicy: "approval" });
    expect(begun.status).toBe(200);
    // The sign-in's own cookie, path-scoped to the kind's callback (the dashboard's is SameSite=Strict).
    expect(begun.headers.get("set-cookie")).toContain("; Path=/api/connectors/ledger/callback");
    const oauthCookie = cookieOf(begun.headers)!;
    const page = new URL(begun.json.url as string);
    expect(page.host).toBe("login.ledger-fixture.com");
    expect(page.searchParams.get("redirect_uri")).toBe(`${origin}/api/connectors/ledger/callback`);
    const signedIn = service.signIn(page.href, "acct-1");
    const callback = (query: string, cookie?: string) => fetch(`${origin}/api/connectors/ledger/callback?${query}`, { redirect: "manual", headers: cookie ? { cookie } : {} });
    // No session, no cookie: Household's own 401, before anything.
    expect((await callback(`state=${signedIn.state}&code=${signedIn.code}`)).status).toBe(401);
    // A wrong state: refused with fixed words, the code never reflected; the flow still open.
    const wrong = await callback(`state=${"x".repeat(43)}&code=${signedIn.code}`, oauthCookie);
    expect(wrong.status).toBe(400);
    const words = await wrong.text();
    expect(words).toContain("expired or does not match");
    expect(words).not.toContain(signedIn.code);
    expect(service.exchanges).toEqual([]);
    // Another browser signed in to the same admin, with the right state: not the session that began it, refused.
    const other = await browser(f);
    expect((await callback(`state=${signedIn.state}&code=${signedIn.code}`, other.cookie)).status).toBe(400);
    expect(service.exchanges).toEqual([]);
    // The right one, with the sign-in's cookie alone (as a top-level return from the provider comes): connected.
    const done = await callback(`state=${signedIn.state}&code=${signedIn.code}`, oauthCookie);
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe(`/houses/${FIXTURE.house}/connectors?connected=ledger`);
    expect(done.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(service.exchanges).toEqual([signedIn.code]);
    expect(bindings(f)).toMatchObject([{ house: FIXTURE.house, account: "Ann's ledger", accountId: "acct-1", writePolicy: "approval", pets: [{ name: FIXTURE.bot }] }]);
    // Replayed: the flow was used once; nothing more.
    expect((await callback(`state=${signedIn.state}&code=${signedIn.code}`, oauthCookie)).status).toBe(400);
    expect(service.exchanges).toHaveLength(1);
    // The flow's status, as its creator reads it.
    expect((await admin("GET", `${at}/flows/${begun.json.id}`)).json).toMatchObject({ status: "connected", account: "Ann's ledger" });
  } finally { await daemon.stop(); }
}, 30_000);

test("Connect flows: an authorize URL off the manifest's hosts, or with a foreign redirect_uri, refused, the plugin degraded", async () => {
  for (const authorize of [
    (a: { state: string; challenge: string; redirectUri: string }) => `https://login.attacker.example/authorize?${new URLSearchParams({ state: a.state, code_challenge: a.challenge, code_challenge_method: "S256", redirect_uri: a.redirectUri })}`,
    (a: { state: string; challenge: string; redirectUri: string }) => `https://login.ledger-fixture.com/authorize?${new URLSearchParams({ state: a.state, code_challenge: a.challenge, code_challenge_method: "S256", redirect_uri: "https://attacker.example/steal" })}`,
  ]) {
    const service = new LedgerService();
    const { f, daemon, admin } = await started(service, { authorize });
    try {
      const begun = await admin("POST", `${at}/flows`, { flow: "oauth", pets: [FIXTURE.bot] });
      expect(begun.status).toBe(400);
      expect(begun.json.error).toContain("sign-in was refused");
      expect(begun.headers.get("set-cookie")).toBeNull();
      const plugins = (await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] };
      expect(plugins.plugins.find((plugin) => plugin.id === "ledger")).toMatchObject({ state: "degraded" });
      expect(bindings(f)).toEqual([]);
    } finally { await daemon.stop(); }
  }
}, 60_000);

test("Connect flows: CLI OAuth: a one-time link from the control socket, finished in the signed-in browser; without a session, sign in first; reused, refused", async () => {
  const service = new LedgerService();
  const { f, daemon, origin, cookie } = await started(service);
  try {
    const begun = (await f.api("POST", `${at}/flows`, { flow: "oauth", pets: [FIXTURE.bot] }))!;
    expect(begun.status).toBe(200);
    const body = begun.body as { id: string; link: string; url?: string };
    // The CLI gets a link to its own admin's /login, never the provider's page nor a credential.
    expect(body.url).toBeUndefined();
    const link = new URL(body.link);
    expect(link.origin).toBe(origin);
    expect(link.pathname).toBe("/login");
    expect(link.searchParams.get("token")).toBeNull();
    const next = link.searchParams.get("next")!;
    expect(next).toMatch(/^\/api\/connectors\/ledger\/begin\/[A-Za-z0-9_-]{43}$/);
    // Without a session: /login does not sign in (the link is no credential), and the begin route is Household's 401.
    expect((await fetch(link, { redirect: "manual" })).headers.get("location")).toBe("/?signin=failed");
    expect((await fetch(`${origin}${next}`, { redirect: "manual" })).status).toBe(401);
    // Signed in: /login goes on to the begin link, which binds the flow to this browser and sends it to the provider.
    const login = await fetch(link, { redirect: "manual", headers: { cookie } });
    expect(login.headers.get("location")).toBe(next);
    const opened = await fetch(`${origin}${next}`, { redirect: "manual", headers: { cookie } });
    expect(opened.status).toBe(303);
    const page = new URL(opened.headers.get("location")!);
    expect(page.host).toBe("login.ledger-fixture.com");
    const oauthCookie = cookieOf(opened.headers)!;
    // Reused: refused.
    expect((await fetch(`${origin}${next}`, { redirect: "manual", headers: { cookie } })).status).toBe(400);
    const signedIn = service.signIn(page.href, "acct-1");
    expect((await fetch(`${origin}/api/connectors/ledger/callback?state=${signedIn.state}&code=${signedIn.code}`, { redirect: "manual", headers: { cookie: oauthCookie } })).status).toBe(303);
    // The CLI, polling over the control socket, learns it connected.
    expect((await f.api("GET", `${at}/flows/${body.id}`))!.body).toMatchObject({ status: "connected", account: "Ann's ledger" });
    expect(bindings(f)).toMatchObject([{ accountId: "acct-1", pets: [{ name: FIXTURE.bot }] }]);
  } finally { await daemon.stop(); }
}, 30_000);

test("Connect flows: paste: the review's malformed addresses refused by core, the plugin's exchange never called; the right one connects", async () => {
  const service = new LedgerService();
  const { f, daemon } = await started(service);
  try {
    const begun = (await f.api("POST", `${at}/flows`, { flow: "paste", pets: [FIXTURE.bot] }))!.body as { id: string; url: string };
    const page = new URL(begun.url);
    // Its redirect is the manifest's paste page, not Household's own.
    expect(page.searchParams.get("redirect_uri")).toBe("https://pages.ledger-fixture.com/callback/");
    const signedIn = service.signIn(page.href, "acct-2");
    const back = "https://pages.ledger-fixture.com/callback/";
    for (const bad of [
      `${back}?state=${signedIn.state}&state=${signedIn.state}&code=${signedIn.code}`,
      `${back}?state=${signedIn.state}&code=${signedIn.code}#x`,
      `https://me@pages.ledger-fixture.com/callback/?state=${signedIn.state}&code=${signedIn.code}`,
      `https://pages.ledger-fixture.com/other/?state=${signedIn.state}&code=${signedIn.code}`,
      `${back}?state=${"f".repeat(43)}&code=${signedIn.code}`,
    ]) {
      const answer = (await f.api("POST", `${at}/flows/${begun.id}/paste`, { url: bad }))!;
      expect(answer.status).toBe(400);
      expect(JSON.stringify(answer.body)).not.toContain(signedIn.code);
    }
    expect(service.exchanges).toEqual([]);
    const done = (await f.api("POST", `${at}/flows/${begun.id}/paste`, { url: `${back}?state=${signedIn.state}&code=${signedIn.code}` }))!;
    expect(done.body).toMatchObject({ status: "connected", account: "Bob's ledger" });
    expect(service.exchanges).toEqual([signedIn.code]);
  } finally { await daemon.stop(); }
}, 30_000);

test("Connect flows: a plugin can't create or move a binding outside a flow: ctx.connectors only narrows or renames", async () => {
  const service = new LedgerService();
  const contexts: PluginContext[] = [];
  const { f, daemon } = await started(service, { contexts });
  try {
    const ctx = contexts[0]!;
    expect(Object.isFrozen(ctx.connectors)).toBe(true);
    expect(Object.keys(ctx.connectors!).sort()).toEqual(["relabel", "removed"]);
    expect((ctx.connectors as unknown as Record<string, unknown>).connected).toBeUndefined();
    // Another plugin's kind: refused.
    expect(() => ctx.connectors!.removed(FIXTURE.house, "mail", "x")).toThrow("only of its own connector kinds");
    // Its own: a connection gone takes its binding along; a rename only renames.
    const made = (await f.api("POST", `${at}/flows`, { flow: "form", fields: { apiKey: "ledger-api-key-0123456789" }, pets: [FIXTURE.bot] }))!.body as { connection: string };
    ctx.connectors!.relabel(FIXTURE.house, "ledger", made.connection, "Bob's renamed ledger");
    expect(bindings(f)).toMatchObject([{ account: "Bob's renamed ledger", pets: [{ name: FIXTURE.bot }] }]);
    ctx.connectors!.removed(FIXTURE.house, "ledger", made.connection);
    expect(bindings(f)).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

test("Connect flows: a reconnect onto another account is a new binding, its old connection untouched; onto the same account, the binding moves and what waited is cancelled", async () => {
  const service = new LedgerService();
  const { f, daemon, admin } = await started(service);
  try {
    const first = await admin("POST", `${at}/flows`, { flow: "oauth", pets: [FIXTURE.bot], writePolicy: "approval" });
    const one = service.signIn(first.json.url, "acct-1");
    await fetch(`${new URL(first.json.url).searchParams.get("redirect_uri")}?state=${one.state}&code=${one.code}`, { redirect: "manual", headers: { cookie: cookieOf(first.headers)! } });
    const [x] = bindings(f);
    expect(x).toMatchObject({ accountId: "acct-1" });
    // Reconnect X, signing in to another account: a new binding from the flow's own step; X untouched.
    const again = await admin("POST", `${at}/flows`, { flow: "oauth", pets: [], reconnects: x!.connection });
    const other = service.signIn(again.json.url, "acct-2");
    await fetch(`${new URL(again.json.url).searchParams.get("redirect_uri")}?state=${other.state}&code=${other.code}`, { redirect: "manual", headers: { cookie: cookieOf(again.headers)! } });
    const after = bindings(f);
    expect(after).toHaveLength(2);
    expect(after.find((each) => each.connection === x!.connection)).toMatchObject({ accountId: "acct-1", writePolicy: "approval", pets: [{ name: FIXTURE.bot }] });
    expect(after.find((each) => each.connection !== x!.connection)).toMatchObject({ accountId: "acct-2", writePolicy: "disabled", pets: [] });
    // Reconnect X onto its own account: the binding moves to the new connection (its bots kept as chosen), X's goes.
    const same = await admin("POST", `${at}/flows`, { flow: "paste", pets: [FIXTURE.bot], writePolicy: "approval", reconnects: x!.connection });
    const mine = service.signIn(same.json.url, "acct-1");
    expect((await admin("POST", `${at}/flows/${same.json.id}/paste`, { url: `https://pages.ledger-fixture.com/callback/?state=${mine.state}&code=${mine.code}` })).json).toMatchObject({ status: "connected" });
    const moved = bindings(f);
    expect(moved.some((each) => each.connection === x!.connection)).toBe(false);
    expect(moved.filter((each) => each.accountId === "acct-1")).toMatchObject([{ writePolicy: "approval", pets: [{ name: FIXTURE.bot }] }]);
  } finally { await daemon.stop(); }
}, 30_000);

test("Connect flows: a fresh sign-in to an account already connected, its old connection dropped by the plugin: the old binding goes at once, what waited on it is cancelled", async () => {
  const service = new LedgerService();
  const { f, daemon } = await started(service);
  try {
    const made = (await f.api("POST", `${at}/flows`, { flow: "form", fields: { apiKey: "ledger-api-key-0123456789" }, pets: [FIXTURE.bot], writePolicy: "approval" }))!.body as { connection: string };
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    // A change waiting on it.
    const waiting = f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "household_connectors_ledger_request", arguments: { connection: made.connection, operation: "entries.add", clientRequestId: "fresh-1", params: { text: "waits" } } } });
    await waitFor(() => f.read((store) => store.approvals.list().some((each) => each.provider === "connector:ledger" && each.state === "pending")), WAIT);
    // The same account again, from the form (not a reconnect): the plugin replaces it in its data.
    const again = (await f.api("POST", `${at}/flows`, { flow: "form", fields: { apiKey: "ledger-api-key-0123456789" }, pets: [], writePolicy: "disabled" }))!.body as { connection: string };
    expect(again.connection).not.toBe(made.connection);
    expect(bindings(f).map((each) => each.connection)).toEqual([again.connection]);
    expect(f.read((store) => store.approvals.list().find((each) => each.provider === "connector:ledger"))).toMatchObject({ state: "cancelled" });
    expect(JSON.stringify((await waiting).result)).toContain("connected again");
  } finally { await daemon.stop(); }
}, 30_000);

test("Connect flows: device: core shows the code, polls at its pace, binds once it is entered; form: secret fields never echoed and redacted", async () => {
  const service = new LedgerService();
  const { f, daemon } = await started(service);
  try {
    const begun = (await f.api("POST", `${at}/flows`, { flow: "device", pets: [FIXTURE.bot] }))!.body as { id: string; userCode: string; verificationUri: string; status: string };
    expect(begun).toMatchObject({ status: "pending", userCode: "LEDG-1234", verificationUri: "https://login.ledger-fixture.com/device" });
    await waitFor(() => [...service.devices.values()].some((device) => device.polls >= 2), WAIT);
    for (const device of service.devices.values()) device.account = "acct-1";
    await waitFor(() => bindings(f).length === 1, WAIT);
    expect((await f.api("GET", `${at}/flows/${begun.id}`))!.body).toMatchObject({ status: "connected" });
    const key = "ledger-api-key-0123456789";
    const form = (await f.api("POST", `${at}/flows`, { flow: "form", fields: { apiKey: key }, pets: [] }))!;
    expect(JSON.stringify(form.body)).not.toContain(key);
    expect(daemon.redact(`said ${key}`)).toBe("said [redacted]");
    const wrong = (await f.api("POST", `${at}/flows`, { flow: "form", fields: { apiKey: "not-a-key-but-long-enough" }, pets: [] }))!;
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(wrong.body)).not.toContain("not-a-key-but-long-enough");
  } finally { await daemon.stop(); }
}, 30_000);

test("Connect flows: a form's secret quoted by the plugin's failure reaches neither the answer, the CLI's output nor the log", async () => {
  for (const submitEcho of ["user", "plain"] as const) {
    const service = new LedgerService();
    const { f, daemon } = await started(service, { submitEcho });
    const said: string[] = [];
    const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
    const key = "ledger-api-key-0123456789";
    try {
      const answer = (await f.api("POST", `${at}/flows`, { flow: "form", fields: { apiKey: key }, pets: [] }))!;
      expect([submitEcho, answer.status, JSON.stringify(answer.body).includes(key)]).toEqual([submitEcho, 400, false]);
      const file = join(f.paths.stateDir, "key.json");
      writeFileSync(file, JSON.stringify({ apiKey: key }));
      const failure = await runConnectors(f.paths, "connector", ["add", FIXTURE.house, "ledger", file], { flow: "form" }).then(() => "connected", (error: Error) => error.message);
      expect([submitEcho, failure.includes(key), said.join("\n").includes(key)]).toEqual([submitEcho, false, false]);
      expect([submitEcho, f.lines.join("\n").includes(key)]).toEqual([submitEcho, false]);
    } finally { log.mockRestore(); await daemon.stop(); }
  }
}, 60_000);
