import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SourceSummary } from "./api";
import { FlowField } from "./components/connect-flow";
import { committedAccount, SourceAccountsSection, SourceLine, SourceSecretDialog } from "./components/source-secrets";
import { ApiError } from "./api";

/*
 * Secrets → Add from <source> (G2): a secret whose value a plugin's credential source gives, from an account the
 * workspace has or a new one by the source's form; its row says where its value comes from; the accounts listed with
 * the secrets that use them. A form's secret field (a private key) is a masked, write-only text area.
 */

const FIELDS = [
  { key: "appId", label: "App ID", type: "string" as const, maxLength: 20 },
  { key: "privateKey", label: "Private key", type: "string" as const, secret: true as const, multiline: true as const, hint: "The .pem file GitHub gave." },
];
const SOURCE: SourceSummary = {
  id: "github-app", label: "GitHub App", plugin: "github-app", pluginLabel: "GitHub App", hosts: ["api.github.com", "github.com"],
  flows: [{ kind: "form", label: "Add an installation of your GitHub App", fields: FIELDS }],
  accounts: [{ id: "2000002", account: "acme (installation 2000002)", secrets: ["gh"] }, { id: "2000003", account: "beta (installation 2000003)", secrets: [], trouble: "GitHub refused a token: HTTP 500" }], revision: "r1",
};

test("Add from a source: the workspace's accounts to choose, or a new one by its form; the secret's name, variable and the source's hosts", () => {
  const html = renderToStaticMarkup(<SourceSecretDialog house="work" source={SOURCE} onClose={() => {}} saved={async () => {}} />);
  expect(html).toContain("Add from GitHub App");
  expect(html).toContain("acme (installation 2000002)");
  expect(html).toContain("Used by gh");
  expect(html).toContain("GitHub refused a token: HTTP 500");
  expect(html).toContain("Add an installation of your GitHub App");
  expect(html).toContain('value="api.github.com, github.com"');
  expect(html).toContain("A token you saved yourself as a secret is unaffected.");
  // An account chosen: its form is not shown.
  expect(html).not.toContain("Private key");
});

test("a source with no account yet: its form first, the private key a masked text area with nothing in it", () => {
  const html = renderToStaticMarkup(<SourceSecretDialog house="work" source={{ ...SOURCE, accounts: [] }} onClose={() => {}} saved={async () => {}} />);
  expect(html).toContain("Add account and secret");
  expect(html).toMatch(/<textarea[^>]*class="control mono masked"[^>]*><\/textarea>/);
  expect(html).toContain("The .pem file GitHub gave.");
  // Its plugin off: said, nothing to fill in.
  const off = renderToStaticMarkup(<SourceSecretDialog house="work" source={{ ...SOURCE, unavailable: "not available: needs plugin GitHub App (off)", flows: [], accounts: [] }} onClose={() => {}} saved={async () => {}} />);
  expect(off).toContain("GitHub App can&#x27;t be used now: not available: needs plugin GitHub App (off).");
  expect(off).not.toContain("<textarea");
});

test("a secret from a source says where its value comes from, or why it gets none; the accounts with their secrets, one in use not removable", () => {
  expect(renderToStaticMarkup(<SourceLine source={{ source: "github-app", label: "GitHub App", account: "2000002", accountLabel: "acme (installation 2000002)" }} />)).toContain("From GitHub App · acme (installation 2000002)");
  const off = renderToStaticMarkup(<SourceLine source={{ source: "github-app", label: "GitHub App", account: "2000002", unavailable: "not available: needs plugin GitHub App (off)" }} />);
  expect(off).toContain("From GitHub App · 2000002");
  expect(off).toContain("not available: needs plugin GitHub App (off)");
  const accounts = renderToStaticMarkup(<SourceAccountsSection sources={[SOURCE]} onRemove={() => {}} />);
  expect(accounts).toContain("GitHub App accounts");
  expect(accounts).toContain("deletes what Household keeps for it (its private key) at once");
  expect(accounts).toMatch(/disabled="" title="Used by gh: remove those secrets first"/);
  expect(renderToStaticMarkup(<SourceAccountsSection sources={[{ ...SOURCE, accounts: [] }]} onRemove={() => {}} />)).toBe("");
});

test("a connect form's multiline field is a text area; a secret one is masked and never filled from what a connection says", () => {
  expect(renderToStaticMarkup(<FlowField field={FIELDS[1]!} value="" onChange={() => {}} />)).toMatch(/<textarea[^>]*masked/);
  expect(renderToStaticMarkup(<FlowField field={{ key: "notes", label: "Notes", type: "string", multiline: true }} value="a" onChange={() => {}} />)).toMatch(/<textarea[^>]*class="control"[^>]*>a<\/textarea>/);
});

test("an add whose account went in but whose secret did not: the account is read from the answer, so the retry adds only the secret", () => {
  expect(committedAccount(new ApiError("added, not saved", 409, { error: "added, not saved", account: { account: "2000002", label: "acme" } }))).toBe("2000002");
  expect(committedAccount(new ApiError("refused", 400, { error: "refused" }))).toBeUndefined();
  expect(committedAccount(new Error("other"))).toBeUndefined();
});
