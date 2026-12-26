import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { api, type BotView, type ConnectorSummary, type WorkspaceView } from "./api";
import { beginLabel, ConnectFlow, flowInput, initialFields } from "./components/connect-flow";
import { ConnectorSetup } from "./components/workspace-connectors";
import { pluginLib } from "../src/app/plugin-host";
import { PLUGIN_CONNECTOR_ROUTES } from "../src/app/plugin-connectors";
import { LedgerService, ledgerPlugin } from "../test/plugins/fixture-connector";

/*
 * The one connect dialog for every plugin's connector kind (p4-design.md §3.3), exercised with the fixture connector's
 * own flows (Ledger: oauth with a field, paste, device, a form with a secret): each flow's fields rendered as its type
 * says, the bots and access core adds as every flow's last step, the calls it makes to core's frame.
 */

const owl: BotView = { name: "owl", title: "Owl", ownTitle: "Owl", display: "🦉 Owl", emoji: "🦉", ownEmoji: "🦉", aliases: [], agent: "a", model: "m", settings: {}, mode: null, key: "k", problem: null, state: "running" };
const house: WorkspaceView = { name: "work", allow: [], owners: [], pets: [owl], channels: [] };

/** The Ledger kind as `/connectors` lists it: its flows as the fixture plugin describes them. */
const described = ledgerPlugin(new LedgerService()).describe!(pluginLib()).connectors![0]!;
const ledger: ConnectorSummary = {
  kind: "ledger", label: described.label, ready: true, connect: "flows", plugin: "ledger",
  accounts: [{ id: "c1", account: "Ann's ledger", bots: ["owl"], access: "approval", needsReconnect: true }],
  flows: described.connect.map((flow) => ({ kind: flow.kind, label: flow.label, fields: flow.fields ?? [], reconnect: flow.reconnect === true })),
};
const flow = (kind: string) => ledger.flows!.find((each) => each.kind === kind)!;

test("several ways to connect: chosen first; one way alone goes straight to its form", () => {
  const html = renderToStaticMarkup(<ConnectFlow house={house} kind={ledger} onClose={() => {}} saved={async () => {}} />);
  expect(html).toContain("Connect Ledger");
  expect(html).toContain("How to connect");
  for (const each of ledger.flows!) expect(html).toContain(each.label.replaceAll("'", "&#x27;"));
  const one = renderToStaticMarkup(<ConnectFlow house={house} kind={{ ...ledger, flows: [flow("form")] }} onClose={() => {}} saved={async () => {}} />);
  expect(one).not.toContain("How to connect");
  // A form's secret is a password field; the bots and access are core's last step, read only and no bots by default.
  expect(one).toMatch(/type="password"/);
  expect(one).toContain("API key");
  expect(one).toContain("Bot access");
  expect(one).toMatch(/checked=""[^>]*value="disabled"|value="disabled"[^>]*checked=""/);
  expect(one).not.toMatch(/role="switch"[^>]*checked=""/);
  expect(one).toContain(">Connect<");
});

test("a flow's options as switches; each flow's own first step; a reconnect offers only the flows that reconnect, with the account's bots and access", () => {
  const oauth = renderToStaticMarkup(<ConnectFlow house={house} kind={{ ...ledger, flows: [flow("oauth")] }} onClose={() => {}} saved={async () => {}} />);
  expect(oauth).toContain("Books");
  expect(oauth).toContain("Archive");
  expect(oauth).toContain("Continue to Ledger");
  expect(beginLabel(flow("paste"), "Ledger")).toBe("Open the sign-in page");
  expect(beginLabel(flow("device"), "Ledger")).toBe("Get a code");
  const again = renderToStaticMarkup(<ConnectFlow house={house} kind={ledger} existing={{ id: "c1", account: "Ann's ledger", services: [], writable: [], bots: ["owl"], access: "approval", needsReconnect: true }} onClose={() => {}} saved={async () => {}} />);
  expect(again).toContain("Reconnect Ann&#x27;s ledger");
  // oauth and paste reconnect; device and form don't.
  expect(again).toContain(flow("oauth").label);
  expect(again).not.toContain(flow("device").label);
  expect(again).not.toContain(flow("form").label);
  const off = renderToStaticMarkup(<ConnectFlow house={house} kind={{ ...ledger, ready: false, flows: [], needsPlugin: "Ledger needs plugin Ledger, which is off" }} onClose={() => {}} saved={async () => {}} />);
  expect(off).toContain("needs plugin Ledger, which is off");
});

test("what the form sends: its own fields (an empty text left out), the bots, the access, the account it reconnects", () => {
  expect(initialFields(flow("oauth").fields)).toEqual({ books: [] });
  expect(initialFields(flow("form").fields)).toEqual({ apiKey: "", name: "" });
  expect(flowInput(flow("form"), { apiKey: "k", name: "", other: 1 }, ["owl"], "auto")).toEqual({ flow: "form", fields: { apiKey: "k" }, pets: ["owl"], writePolicy: "auto" });
  expect(flowInput(flow("oauth"), { books: ["main"] }, [], "disabled", "c1")).toEqual({ flow: "oauth", fields: { books: ["main"] }, pets: [], writePolicy: "disabled", reconnects: "c1" });
});

test("Add connector lists the plugins' kinds beside Household's own", () => {
  const html = renderToStaticMarkup(<ConnectorSetup plugins={[ledger]} onClose={() => {}} onSlack={() => {}} onMicrosoft={() => {}} onMail={() => {}} onWhatsApp={() => {}} />);
  expect(html).toContain("Ledger");
  expect(html).toContain("Sign in on Ledger · Sign in and paste the address");
});

test("its calls are core's frame's routes: begin, follow, paste, cancel, list, access, disconnect", async () => {
  const original = globalThis.fetch;
  const requests: { url: string; method: string; body?: unknown }[] = [];
  try {
    globalThis.fetch = (async (url, options) => {
      requests.push({ url: String(url), method: options!.method!, ...(options!.body ? { body: JSON.parse(options!.body as string) } : {}) });
      return Response.json({});
    }) as typeof fetch;
    await api.beginConnectorFlow("my work", "ledger", { flow: "form", fields: { apiKey: "k" }, pets: ["owl"], writePolicy: "auto" });
    await api.connectorFlow("my work", "ledger", "f1");
    await api.pasteConnectorFlow("my work", "ledger", "f1", "https://pages.ledger-fixture.com/callback/?state=s&code=c");
    await api.cancelConnectorFlow("my work", "ledger", "f1");
    await api.pluginConnections("my work", "ledger");
    await api.disconnectConnection("my work", "ledger", "c 1");
    await api.shareConnection("my work", "ledger", "c1", ["owl"], "approval");
    expect(requests.map(({ url, method }) => `${method} ${url}`)).toEqual([
      "POST /api/houses/my%20work/connectors/ledger/flows", "GET /api/houses/my%20work/connectors/ledger/flows/f1",
      "POST /api/houses/my%20work/connectors/ledger/flows/f1/paste", "DELETE /api/houses/my%20work/connectors/ledger/flows/f1",
      "GET /api/houses/my%20work/connectors/ledger", "DELETE /api/houses/my%20work/connectors/ledger/c%201",
      "PATCH /api/houses/my%20work/connectors/ledger/c1/access",
    ]);
    // Every one but the access route (`CONNECTOR_ACCESS_ROUTES`, every kind's) is a route of core's frame.
    for (const request of requests.slice(0, 6)) {
      const path = new URL(request.url, "http://x").pathname;
      expect([path, PLUGIN_CONNECTOR_ROUTES.some((route) => route.method === request.method && route.pattern.test(path))]).toEqual([path, true]);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("a reconnect's form starts from what its connection has; a new one from each field's default", () => {
  const fields = [{ key: "services", label: "Services", type: "enums" as const, options: [{ value: "gmail", label: "Gmail" }, { value: "drive", label: "Drive" }], default: ["gmail", "drive"] }, { key: "token", label: "Token", type: "string" as const, secret: true as const }];
  expect(initialFields(fields)).toEqual({ services: ["gmail", "drive"], token: "" });
  expect(initialFields(fields, { services: ["gmail"], token: "never-shown" })).toEqual({ services: ["gmail"], token: "" });
});

test("M1 in the admin: reconnecting a Gmail-only account opens with Gmail alone ticked, a new one with all three", () => {
  const services = { key: "services", label: "Services", type: "enums" as const, options: [{ value: "gmail", label: "Gmail" }, { value: "drive", label: "Drive" }, { value: "calendar", label: "Calendar" }], default: ["gmail", "drive", "calendar"] };
  const google: ConnectorSummary = { kind: "google", label: "Google", ready: true, connect: "flows", plugin: "google", accounts: [], flows: [{ kind: "oauth", label: "Sign in with Google", fields: [services], reconnect: true }] };
  /** Each service's switch as rendered: whether it is on. */
  const ticked = (html: string) => Object.fromEntries(services.options.map(({ label }) => [label, new RegExp(`>${label}</span></span><input[^>]*checked=""`).test(html)]));
  const again = renderToStaticMarkup(<ConnectFlow house={house} kind={google} existing={{ id: "g1", account: "me@example.com", services: ["gmail"], writable: [], bots: [], access: "disabled", needsReconnect: false, fields: { services: ["gmail"] } }} onClose={() => {}} saved={async () => {}} />);
  expect(again).toContain("Reconnect me@example.com");
  expect(ticked(again)).toEqual({ Gmail: true, Drive: false, Calendar: false });
  const fresh = renderToStaticMarkup(<ConnectFlow house={house} kind={google} onClose={() => {}} saved={async () => {}} />);
  expect(ticked(fresh)).toEqual({ Gmail: true, Drive: true, Calendar: true });
});
