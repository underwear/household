import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectorSetup, ConnectorTrouble, pluginAccountLine, WorkspaceConnectors } from "./components/workspace-connectors";
import type { ConnectorSummary, WorkspaceView } from "./api";

const house = { name: "work", pets: [{ name: "sibling", title: "Пупс" }], channels: [], owners: [] } as unknown as WorkspaceView;

test("Connectors: one list for every kind under one Add connector", () => {
  const html = renderToStaticMarkup(<WorkspaceConnectors house={house} notify={() => {}} />);
  expect(html.match(/<h2/g) ?? []).toHaveLength(0); // no section of its own for any kind
  expect(html).toContain("+ Add connector");
  expect(html).toContain("Loading…");
});

test("Slack is offered as its plugin's kind, through the one connect dialog: no steps of its own in the admin", () => {
  const slack: ConnectorSummary = { kind: "slack", label: "Slack", ready: true, connect: "flows", accounts: [], plugin: "slack-connector", flows: [{ kind: "paste", label: "Sign in with Slack", fields: [], reconnect: true }, { kind: "form", label: "Use a user token of your own Slack app", fields: [], reconnect: true }] };
  const html = renderToStaticMarkup(<ConnectorSetup plugins={[slack]} onClose={() => {}} onMail={() => {}} onWhatsApp={() => {}} />);
  expect(html.match(/>Slack</g) ?? []).toHaveLength(1);
  expect(html).toContain("Sign in with Slack · Use a user token of your own Slack app");
  // Without its plugin on, Slack is not offered at all.
  expect(renderToStaticMarkup(<ConnectorSetup onClose={() => {}} onMail={() => {}} onWhatsApp={() => {}} />)).not.toContain(">Slack<");
});

test("Microsoft To Do is offered as its plugin's kind, through the one connect dialog: a code to enter on Microsoft's page, no steps of its own", () => {
  const microsoft: ConnectorSummary = { kind: "microsoft", label: "Microsoft To Do", ready: true, connect: "flows", accounts: [], plugin: "microsoft", flows: [{ kind: "device", label: "Sign in with a code on Microsoft's page", fields: [], reconnect: true }] };
  const html = renderToStaticMarkup(<ConnectorSetup plugins={[microsoft]} onClose={() => {}} onMail={() => {}} onWhatsApp={() => {}} />);
  expect(html.match(/>Microsoft To Do</g) ?? []).toHaveLength(1);
  expect(html).toContain("Sign in with a code on Microsoft&#x27;s page");
  // Without its plugin on, it is not offered at all.
  expect(renderToStaticMarkup(<ConnectorSetup onClose={() => {}} onMail={() => {}} onWhatsApp={() => {}} />)).not.toContain("Microsoft To Do");
});

test("an account whose sign-in allows no changes says so under an access that would allow them, never under read only", () => {
  const slack = { label: "Slack" };
  expect(pluginAccountLine(slack, { access: "auto", signInReadOnly: true })).toBe("Slack · full access · its sign-in allows no changes: reconnect it allowing them");
  expect(pluginAccountLine(slack, { access: "approval", signInReadOnly: true })).toBe("Slack · ask me first · its sign-in allows no changes: reconnect it allowing them");
  expect(pluginAccountLine(slack, { access: "disabled", signInReadOnly: true })).toBe("Slack · read only");
  expect(pluginAccountLine(slack, { access: "auto" })).toBe("Slack · full access");
  expect(pluginAccountLine({ ...slack, needsPlugin: "needs plugin Slack connector" }, { access: "auto" })).toBe("Slack · full access · needs plugin Slack connector");
});

test("a kind of connector that isn't working is said with why; the others say nothing", () => {
  const html = renderToStaticMarkup(<ConnectorTrouble kinds={[
    { kind: "microsoft", label: "Microsoft To Do", ready: true, connect: "admin", accounts: [], trouble: "its bots' access could not be updated, so none of its bots may use it" },
    { kind: "mail", label: "Email", ready: true, connect: "form", accounts: [] },
  ]} />);
  expect(html).toBe(`<p class="error" role="alert">Microsoft To Do isn&#x27;t working right now: its bots&#x27; access could not be updated, so none of its bots may use it. Household tries it again at its next reload; its log says what failed.</p>`);
});
