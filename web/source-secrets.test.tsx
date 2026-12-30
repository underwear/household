import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SourceSummary } from "./api";
import { FlowField } from "./components/connect-flow";
import { committedAccount, SourceAccountsSection, SourceLine, SourceSecretDialog } from "./components/source-secrets";
import { api, ApiError } from "./api";
import { sourceAccountSeen } from "./components/secrets";
import { deleteWorkspaceState, deletionError } from "./components/workspace";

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
  accounts: [{ id: "2000002", account: "acme (installation 2000002)", secrets: ["gh"], version: "v2" }, { id: "2000003", account: "beta (installation 2000003)", secrets: [], trouble: "GitHub refused a token: HTTP 500", version: "v3" }], revision: "r1",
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
  // Hidden from bots can be chosen as it is added; never "Scouts may use" (a source's never reaches a scout).
  expect(html).toContain("Hide from bots");
  expect(html).not.toContain("Scouts may use");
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
  expect(committedAccount(new ApiError("added, not saved", 409, { error: "added, not saved", account: { account: "2000002", label: "acme", version: "v7" } }))).toEqual({ account: "2000002", version: "v7" });
  expect(committedAccount(new ApiError("refused", 400, { error: "refused" }))).toBeUndefined();
  expect(committedAccount(new Error("other"))).toBeUndefined();
});

/** The requests the admin's client sends, as fetch sees them (each answered `body`). */
async function sent(run: () => Promise<unknown>, body: unknown = {}): Promise<{ method: string; url: string }[]> {
  const seen: { method: string; url: string }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: { method: string }) => { seen.push({ method: init.method, url }); return new Response(JSON.stringify(body), { status: 200 }); }) as unknown as typeof fetch;
  try { await run(); } finally { globalThis.fetch = real; }
  return seen;
}

test("H10: removing an account sends what the owner chose, as listed when the dialog opened: the workspace's revision and the account's version, never re-read", async () => {
  const seen = sourceAccountSeen(SOURCE, "2000003");
  expect(seen).toEqual({ revision: "r1", version: "v3" });
  // The list read again (the workspace remade, the account replaced) changes nothing of what the open dialog sends.
  const later = { ...SOURCE, revision: "r9", accounts: SOURCE.accounts.map((each) => ({ ...each, version: "v9" })) };
  expect(later.revision).not.toBe(seen.revision);
  expect(await sent(() => api.removeSourceAccount("work", "github-app", "2000003", seen))).toEqual([{ method: "DELETE", url: "/api/houses/work/sources/github-app/accounts/2000003?revision=r1&version=v3" }]);
});

test("H11: the workspace delete dialog can be confirmed only once its accounts were read for the very workspace the page shows, and with accounts only after a deliberate choice", async () => {
  const house = { name: "work", revision: "r1" };
  const view = { house: "work", revision: "r1", consent: "c1", sources: [], unknown: [] };
  const choose = () => {};
  expect(deleteWorkspaceState(house, undefined, undefined, "", choose).blocked).toBe(true);
  const failed = deleteWorkspaceState(house, undefined, "the daemon answered 400", "", choose);
  expect([failed.blocked, renderToStaticMarkup(<>{failed.more}</>)]).toEqual([true, expect.stringContaining("could not be read: the daemon answered 400")]);
  const remade = deleteWorkspaceState(house, { ...view, revision: "r2" }, undefined, "", choose);
  expect([remade.blocked, renderToStaticMarkup(<>{remade.more}</>)]).toEqual([true, expect.stringContaining("was deleted or made again since this page was loaded")]);
  expect(deleteWorkspaceState({ name: "work" }, view, undefined, "", choose).blocked).toBe(true);
  expect(deleteWorkspaceState(house, view, undefined, "", choose)).toEqual({ blocked: false, more: undefined });
  // Accounts: no choice made yet, blocked; each choice taken as made; sources that can't be listed: only keeping them.
  const held = { ...view, sources: [{ source: "github-app", label: "GitHub App", plugin: "github-app", accounts: [{ id: "7", account: "acme" }] }] };
  expect(deleteWorkspaceState(house, held, undefined, "", choose).blocked).toBe(true);
  expect(deleteWorkspaceState(house, held, undefined, "remove", choose)).toMatchObject({ blocked: false, choice: "remove" });
  expect(deleteWorkspaceState(house, held, undefined, "keep", choose)).toMatchObject({ blocked: false, choice: "keep" });
  const off = { ...view, unknown: [{ source: "github-app", label: "GitHub App", plugin: "github-app", why: "needs plugin GitHub App (off)" }] };
  expect(deleteWorkspaceState(house, off, undefined, "remove", choose).blocked).toBe(true);
  expect(renderToStaticMarkup(<>{deleteWorkspaceState(house, off, undefined, "", choose).more}</>)).not.toContain("Remove its");
  // The request carries the page's revision and, to remove, the consent of the accounts read.
  expect(await sent(() => api.deleteWorkspace("work", "keep", held, "remove"))).toEqual([{ method: "DELETE", url: "/api/houses/work?files=keep&revision=r1&accounts=remove&consent=c1" }]);
});

test("M15: a source's form opened on one workspace ends, sending nothing, once its list is read again for another of the name", () => {
  const stale = renderToStaticMarkup(<SourceSecretDialog house="work" source={{ ...SOURCE, revision: "r2" }} opened="r1" onClose={() => {}} saved={async () => {}} />);
  expect(stale).toContain("Workspace work was deleted or made again since this form opened");
  expect(stale).not.toContain("Add an installation of your GitHub App");
});

test("H14: the delete dialog stays bound to the workspace it opened on: a page refreshed for another of the name (another revision) ends it", () => {
  const view = { house: "work", revision: "r1", consent: "c1", sources: [], unknown: [] };
  const choose = () => {};
  expect(deleteWorkspaceState({ name: "work", revision: "r1" }, view, undefined, "", choose, { name: "work", revision: "r1" }).blocked).toBe(false);
  const moved = deleteWorkspaceState({ name: "work", revision: "r1" }, { ...view, revision: "r2" }, undefined, "", choose, { name: "work", revision: "r2" });
  expect([moved.blocked, renderToStaticMarkup(<>{moved.more}</>)]).toEqual([true, expect.stringContaining("changed while this dialog was open")]);
});


test("m10: a workspace deletion's refusal says what was done once, in the daemon's words; only what is left of its accounts is added", () => {
  const words = "removed vault acct-1; vault acct-2 could not be removed: it failed; workspace work was not deleted";
  const failed = deletionError(new ApiError(words, 409, { outcome: { removed: [{ source: "vault", account: "acct-1" }], failed: { source: "vault", account: "acct-2", why: "it failed" }, left: { sources: [{ source: "vault", label: "Vault", plugin: "vault", accounts: [{ id: "acct-2", account: "Vault acct-2" }] }], unknown: [] } } })) as Error;
  expect(failed.message).toBe(`${words}. Left: Vault: account acct-2. Its accounts are read again: review them before trying again.`);
  expect(failed.message.split("removed vault acct-1")).toHaveLength(2);
  // Nothing left, accounts removed: its words, and a fresh review asked (its consent is spent).
  const done = new ApiError("removed vault acct-1; workspace work was not deleted: Household is applying a change now; try again in a moment", 409, { outcome: { removed: [{ source: "vault", account: "acct-1" }] } });
  expect((deletionError(done) as Error).message).toBe("removed vault acct-1; workspace work was not deleted: Household is applying a change now; try again in a moment. Its accounts are read again: review them before trying again.");
  // The first removal failed (nothing removed): its consent is spent all the same; a fresh review is asked.
  const failedFirst = new ApiError("vault acct-1 could not be removed: it failed; workspace work was not deleted", 409, { outcome: { removed: [], failed: { source: "vault", account: "acct-1", why: "it failed" } } });
  expect((deletionError(failedFirst) as Error).message).toEndWith("Its accounts are read again: review them before trying again.");
  const uncertain = new ApiError("no removal was confirmed; workspace work was not deleted", 409, { outcome: { removed: [], uncertain: [{ source: "vault", account: "acct-1", why: "it did not answer in time" }] } });
  expect((deletionError(uncertain) as Error).message).toEndWith("Its accounts are read again: review them before trying again.");
  // Nothing removed, nothing left: as it is.
  const plain = new ApiError("workspace work was deleted or made again since this was asked: nothing was done; look again", 409, { outcome: { removed: [] } });
  expect(deletionError(plain)).toBe(plain);
});
