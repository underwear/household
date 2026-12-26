import { expect, test } from "bun:test";
import { ConnectorWrites } from "../../src/app/connector-writes";
import { MailConnectors } from "../../src/app/mail-connectors";
import { MAIL_CONNECTOR_ROUTES, mailConnectorRoutes } from "../../src/app/mail-connector-routes";
import { MicrosoftConnectors } from "../../src/app/microsoft-connectors";
import { MICROSOFT_CONNECTOR_ROUTES, microsoftConnectorRoutes } from "../../src/app/microsoft-connector-routes";
import { WhatsAppConnectors } from "../../src/app/whatsapp-connectors";
import { WHATSAPP_CONNECTOR_ROUTES, whatsappConnectorRoutes } from "../../src/app/whatsapp-connector-routes";
import type { RouteEntry, Router } from "../../src/app/route-table";
import type { House } from "../../src/core/household";
import type { MailDriver } from "../../src/infra/mail/client";
import type { WhatsAppClient, WhatsAppClientOptions } from "../../src/infra/whatsapp/client";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { waitFor } from "../helpers";
import { ConnectorBindings } from "../../src/app/connector-host";
import { PLUGIN_CONNECTOR_ROUTES } from "../../src/app/plugin-connectors";
import { ALL_SCOPES, googleKit } from "../plugins/google-kit";
import { SLACK_REDIRECT, slackKit } from "../plugins/slack-connector-kit";

/**
 * Write-only credentials, connector routers: every route each router answers (its own table, `tabled`) is driven to a
 * success at least once, and no answer of any of them, success or refusal, carries a stored credential (an OAuth
 * access or refresh token, an authorization or device code, a client secret, a password, a WhatsApp key).
 */

const house: House = { name: "home", pets: [{ name: "alice" }, { name: "bob" }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
const ORIGIN = "http://127.0.0.1:7777";

/** What a router answered, request by request: its method, path and status. */
interface Answer { method: string; path: string; status: number }

/**
 * A router driven by requests: each answer's body and headers (but the OAuth cookie, the session's own) are searched
 * for every stored value; `ok` says what counts as a route's success (2xx unless it is a redirect by design).
 */
function driver(router: Router, base: string, values: () => readonly string[]) {
  const answers: Answer[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL(path, base);
    let response: Response | undefined;
    try {
      response = await router(new Request(url, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }));
    } catch (error) {
      // A refusal thrown (the web routes answer it as a 400 with its message): its message is scanned as the answer.
      response = Response.json({ error: (error as Error).message }, { status: 400 });
    }
    if (!response) throw new Error(`${method} ${url.pathname}: not this router's`);
    const text = await response.text();
    const headers = [...response.headers].filter(([name]) => name !== "set-cookie").map(([name, value]) => `${name}: ${value}`).join("\n");
    for (const value of values()) expect([method, url.pathname, text.includes(value) || headers.includes(value)]).toEqual([method, url.pathname, false]);
    answers.push({ method, path: url.pathname, status: response.status });
    return { status: response.status, json: () => JSON.parse(text) as any };
  };
  return { call, answers };
}

/**
 * Every route of `routes` answered a success at least once (`ok`), unless allowlisted with why; a route added to a
 * table without a request here fails, and so does an allowlisted route that is no longer in the table.
 */
function covered(routes: readonly RouteEntry[], answers: readonly Answer[], ok: (answer: Answer) => boolean = (a) => a.status >= 200 && a.status < 300, allow: Record<string, string> = {}) {
  const key = (route: RouteEntry) => `${route.method} ${route.pattern.source}`;
  for (const route of routes) {
    if (allow[key(route)]) continue;
    expect([key(route), answers.some((a) => a.method === route.method && route.pattern.test(a.path) && ok(a))]).toEqual([key(route), true]);
  }
  for (const listed of Object.keys(allow)) expect(routes.map(key)).toContain(listed);
  expect(routes.length).toBeGreaterThan(0);
}

test("Google's connector routes (its plugin's, through core's frame): each answered, none ever carries a token, a code or the client secret", async () => {
  const values = ["google-private-access", "google-private-refresh", "google-private-code", "google-client-secret"];
  const k = await googleKit({ hostEnv: { HOUSEHOLD_GOOGLE_CLIENT_ID: "client-id", HOUSEHOLD_GOOGLE_CLIENT_SECRET: "google-client-secret" } });
  try {
    k.google.token = () => Response.json({ access_token: "google-private-access", refresh_token: "google-private-refresh", expires_in: 3600, scope: ALL_SCOPES });
    k.google.api = () => Response.json({});
    const session = "household_session_7777=session; household_oauth_7777=session";
    const routed = (request: Request) => k.frame.routes(new Request(request, { headers: { ...Object.fromEntries(request.headers), cookie: session } }));
    const { call, answers } = driver(routed, ORIGIN, () => values);
    const base = "/api/houses/home/connectors/google";
    const started = await call("POST", `${base}/flows`, { flow: "oauth", fields: { services: ["gmail", "drive"] }, pets: ["alice"], writePolicy: "approval" });
    expect(started.status).toBe(200);
    const flow = started.json();
    expect((await call("GET", `${base}/flows/${flow.id}`)).status).toBe(200);
    const start = new URL(flow.url);
    // Google sends the browser back with its code: the callback answers with a redirect to the dashboard (303).
    expect((await call("GET", `/api/connectors/google/callback?code=google-private-code&state=${start.searchParams.get("state")}`)).status).toBe(303);
    expect((await call("GET", "/api/connectors/google/callback?code=google-private-code&state=replayed")).status).toBe(400); // refused: scanned too
    const id = (await call("GET", base)).json().connections[0].id;
    // A sign-in begun and cancelled; the CLI's link (begun from the control socket) opened in the signed-in browser.
    const other = (await call("POST", `${base}/flows`, { flow: "oauth", fields: {}, pets: [], writePolicy: "disabled" })).json();
    expect((await call("DELETE", `${base}/flows/${other.id}`)).status).toBe(200);
    const linked = await k.frame.begin("google", "home", { flow: "oauth", fields: {}, pets: [], writePolicy: "disabled" }, "control-socket", ORIGIN);
    expect((await call("GET", new URL(linked.view.link!).searchParams.get("next")!)).status).toBe(303);
    expect((await call("DELETE", `${base}/${id}`)).status).toBe(200);
    expect((await call("GET", base)).json().connections).toEqual([]);
    expect(k.frame.routes.routes).toBe(PLUGIN_CONNECTOR_ROUTES);
    covered(PLUGIN_CONNECTOR_ROUTES, answers, (a) => /\/(callback|begin\/)/.test(a.path) ? a.status === 303 : a.status >= 200 && a.status < 300, { [`POST ${PLUGIN_CONNECTOR_ROUTES[4]!.pattern.source}`]: "a pasted address: Google signs in on its page, which returns to Household (oauth)" });
  } finally { await k.stop(); }
});

test("Microsoft's connector routes: each answered, none ever carries a token or the device code", async () => {
  const values = ["ms-private-access", "ms-private-refresh", "ms-private-device"];
  let now = 1_000_000;
  const service = new MicrosoftConnectors(new SqliteStore(":memory:"), { bindings: ConnectorBindings.alone((house, name) => `${house}/${name}`), client: { id: "client-id" }, fetcher: async (url) => {
    if (String(url).endsWith("/devicecode")) return Response.json({ device_code: "ms-private-device", user_code: "ABCD-EFGH", verification_uri: "https://login.microsoft.com/device", expires_in: 900, interval: 5 });
    if (String(url).endsWith("/token")) return Response.json({ access_token: "ms-private-access", refresh_token: "ms-private-refresh", expires_in: 3600, scope: "User.Read Tasks.ReadWrite" });
    if (String(url).includes("/me?$select=")) return Response.json({ id: "account-1", mail: "me@example.com", displayName: "Owner" });
    return Response.json({ value: [] });
  }, now: () => now });
  service.setHouses([house]);
  const router = microsoftConnectorRoutes(service);
  expect(router.routes).toBe(MICROSOFT_CONNECTOR_ROUTES);
  const { call, answers } = driver(router, ORIGIN, () => values);
  const base = "/api/houses/home/connectors/microsoft";
  const first = (await call("POST", `${base}/authorize`, { pets: ["alice"], write: true })).json();
  now += 5000;
  expect((await call("POST", `${base}/poll`, { id: first.id })).status).toBe(200);
  const second = (await call("POST", `${base}/authorize`, { pets: ["alice"] })).json();
  expect((await call("POST", `${base}/cancel`, { id: second.id })).status).toBe(200);
  const id = (await call("GET", base)).json().connections[0].id;
  expect((await call("PATCH", `${base}/${id}`, { pets: ["bob"] })).status).toBe(200);
  expect((await call("DELETE", `${base}/${id}`)).status).toBe(200);
  covered(router.routes, answers);
});

test("the Slack connector's routes (its plugin's, through core's frame): each answered, none ever carries a user token, a code or a refresh token", async () => {
  const values = ["xoxp-scan-private-token", "slack-oauth-access", "slack-oauth-refresh", "slack-private-code"];
  const k = await slackKit();
  try {
    k.slack.oauth = () => Response.json({ ok: true, team: { id: "T123" }, authed_user: { id: "U123", token_type: "user", access_token: "slack-oauth-access", refresh_token: "slack-oauth-refresh", expires_in: 3600 } });
    const session = "household_session_7777=session";
    const routed = (request: Request) => k.frame.routes(new Request(request, { headers: { ...Object.fromEntries(request.headers), cookie: session } }));
    const { call, answers } = driver(routed, ORIGIN, () => values);
    const base = "/api/houses/home/connectors/slack";
    // Signed in through Household's Slack app: its address pasted back with Slack's code.
    const started = await call("POST", `${base}/flows`, { flow: "paste", fields: {}, pets: ["alice"], writePolicy: "approval" });
    expect(started.status).toBe(200);
    const flow = started.json();
    expect((await call("GET", `${base}/flows/${flow.id}`)).status).toBe(200);
    const start = new URL(flow.url);
    expect((await call("POST", `${base}/flows/${flow.id}/paste`, { url: `${SLACK_REDIRECT}?state=${start.searchParams.get("state")}&code=slack-private-code` })).status).toBe(200);
    expect((await call("POST", `${base}/flows/${flow.id}/paste`, { url: `${SLACK_REDIRECT}?state=${start.searchParams.get("state")}&code=slack-private-code` })).status).toBe(400); // replayed: scanned too
    // A user token of the owner's own app (another Slack user), and one that is a bot's (refused: scanned too).
    k.slack.identity = { ok: true, team_id: "T123", user_id: "U456", team: "Team", user: "Other" };
    expect((await call("POST", `${base}/flows`, { flow: "form", fields: { token: "xoxp-scan-private-token" }, pets: ["alice"], writePolicy: "disabled" })).status).toBe(200);
    expect((await call("POST", `${base}/flows`, { flow: "form", fields: { token: "xoxb-not-a-user-token" }, pets: [], writePolicy: "disabled" })).status).toBeGreaterThanOrEqual(400);
    const other = (await call("POST", `${base}/flows`, { flow: "paste", fields: {}, pets: [], writePolicy: "disabled" })).json();
    expect((await call("DELETE", `${base}/flows/${other.id}`)).status).toBe(200);
    const ids = (await call("GET", base)).json().connections.map((c: { id: string }) => c.id);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect((await call("DELETE", `${base}/${id}`)).status).toBe(200);
    expect((await call("GET", base)).json().connections).toEqual([]);
    covered(PLUGIN_CONNECTOR_ROUTES, answers, undefined, {
      [`GET ${PLUGIN_CONNECTOR_ROUTES[6]!.pattern.source}`]: "a callback: Slack's sign-in ends on Household's page, whose address is pasted back (paste)",
      [`GET ${PLUGIN_CONNECTOR_ROUTES[7]!.pattern.source}`]: "the CLI's link to a sign-in page in the browser: a paste flow shows its address instead",
    });
  } finally { await k.stop(); }
});

test("mail's connector routes: each answered, none ever carries an IMAP or SMTP password", async () => {
  const values = ["imap-scan-password-0123", "smtp-scan-password-4567"];
  const driverFake: MailDriver = async (_config, op) => {
    if (op === "compose") return { raw: Buffer.from("message").toString("base64") };
    if (op === "send") return { delivery: "sent" };
    return { ok: true };
  };
  const store = new SqliteStore(":memory:");
  const service = new MailConnectors(store, { bindings: ConnectorBindings.alone((house, name) => `${house}/${name}`), files: { read: async () => new Uint8Array(), save: async () => "inbox/x" }, driver: driverFake, writes: new ConnectorWrites(store) });
  service.setHouses([house]);
  const router = mailConnectorRoutes(service);
  expect(router.routes).toBe(MAIL_CONNECTOR_ROUTES);
  const { call, answers } = driver(router, ORIGIN, () => values);
  const base = "/api/houses/home/connectors/mail";
  const endpoint = { host: "127.0.0.1", port: 1143, security: "starttls", username: "user@example.test", password: "imap-scan-password-0123" };
  const config = { title: "Mail", email: "sender@example.test", imap: endpoint, smtp: { ...endpoint, port: 1025, password: "smtp-scan-password-4567" }, sendPolicy: "approval", pets: ["alice"] };
  expect((await call("POST", `${base}/test`, { config })).status).toBe(200);
  const saved = await call("POST", base, config);
  expect(saved.status).toBe(200);
  const id = saved.json().id;
  // Write-only: an edit leaving both passwords empty keeps them.
  expect((await call("PUT", `${base}/${id}`, { ...config, title: "Edited", imap: { ...endpoint, password: "" }, smtp: { ...config.smtp, password: "" } })).status).toBe(200);
  expect((await call("POST", `${base}/test`, { id, config: { ...config, imap: { ...endpoint, password: "" }, smtp: { ...config.smtp, password: "" } } })).status).toBe(200);
  // A send waiting for the owner: listed on the routes (decided under Approvals, never here).
  const sending = service.sendMessage({ house: "home", pet: "alice" }, id, { clientRequestId: "scan", to: ["recipient@example.test"], subject: "Hi", text: "Body" });
  await waitFor(() => service.list("home").sends.some((s) => s.state === "pending"));
  expect((await call("GET", base)).json().sends).toHaveLength(1);
  service.cancelSend({ house: "home", pet: "alice" }, service.list("home").sends[0]!.id);
  await sending;
  expect((await call("GET", base)).status).toBe(200);
  expect((await call("DELETE", `${base}/${id}`)).status).toBe(200);
  covered(router.routes, answers);
});

test("WhatsApp's connector routes: each answered, none ever carries the device's keys", async () => {
  const values = ["whatsapp-private-creds-0123456789"];
  const store = new SqliteStore(":memory:");
  const clients: WhatsAppClientOptions[] = [];
  const factory = (options: WhatsAppClientOptions): WhatsAppClient => {
    clients.push(options);
    return { requestPairingCode: async () => "ABCD1234", end: () => {}, logout: async () => {} } as unknown as WhatsAppClient;
  };
  const service = new WhatsAppConnectors(store, { bindings: ConnectorBindings.alone((house, name) => `${house}/${name}`), data: store.whatsapp, factory });
  service.setHouses([house]);
  const router = whatsappConnectorRoutes(service);
  expect(router.routes).toBe(WHATSAPP_CONNECTOR_ROUTES);
  const { call, answers } = driver(router, "http://localhost:8080", () => values);
  const base = "/api/houses/home/connectors/whatsapp";
  const paired = (await call("POST", `${base}/pair`, { pets: ["alice"], name: "Work" })).json();
  store.whatsapp.authSet(clients.at(-1)!.auth, [["creds", "whatsapp-private-creds-0123456789"]]);
  clients.at(-1)!.events.qr("2@qr-payload");
  clients.at(-1)!.events.open({ jid: "34600111222@s.whatsapp.net", phone: "34600111222", name: "Igor" });
  expect((await call("POST", `${base}/poll`, { id: paired.id })).json()).toMatchObject({ status: "connected" });
  const other = (await call("POST", `${base}/pair`, { pets: [] })).json();
  expect((await call("POST", `${base}/cancel`, { id: other.id })).status).toBe(200);
  const id = (await call("GET", base)).json().connections[0].id;
  expect((await call("PATCH", `${base}/${id}`, { pets: [], name: "Home" })).status).toBe(200);
  expect((await call("DELETE", `${base}/${id}`)).status).toBe(200);
  covered(router.routes, answers);
});

test("a connector router answers only its table: a path outside it is the next router's, another method a 405", async () => {
  const service = new MailConnectors(new SqliteStore(":memory:"), { bindings: ConnectorBindings.alone((house, name) => `${house}/${name}`), files: { read: async () => new Uint8Array(), save: async () => "x" } });
  service.setHouses([house]);
  const router = mailConnectorRoutes(service);
  expect(await router(new Request(`${ORIGIN}/api/houses/home/connectors/mail/a/b`))).toBeUndefined();
  expect(await router(new Request(`${ORIGIN}/api/houses/home/connectors/slack`))).toBeUndefined();
  expect((await router(new Request(`${ORIGIN}/api/houses/home/connectors/mail`, { method: "PATCH" })))!.status).toBe(405);
});
