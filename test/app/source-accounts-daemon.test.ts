import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceSummary } from "../../src/core/secret-sources";
import type { SecretView } from "../../src/app/web-views";
import { waitFor } from "../helpers";
import { vaultBundled, VaultService } from "../plugins/fixture-source";
import { FIXTURE, householdFixture } from "./household-fixture";

/*
 * The accounts of a plugin's credential source through the daemon's API (G2; the web admin and the CLI both call it):
 * listed per workspace, added by the source's form (its secret field never in an answer or a line), a secret added from
 * one of them (`from`, never a typed marker), the Secrets list saying where such a secret's value comes from, and an
 * account removed only once no secret names it, while its plugin is on.
 */

const KEY = "-----BEGIN TEST KEY-----\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0MTIzNDU2Nzg5\n-----END TEST KEY-----";

test("the API: a source's accounts added by its form and removed through it; secrets from them added by account, never typed; where each gets its value said", async () => {
  const service = new VaultService();
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [vaultBundled(service)] } });
  const at = `/api/houses/${FIXTURE.house}`;
  const answers: string[] = [];
  const call = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown) => {
    const answer = (await f.api(method, path, body))!;
    answers.push(JSON.stringify(answer.body));
    return answer;
  };
  const file = (name: string) => (existsSync(join(f.paths.gatewaySecretsDir, name)) ? readFileSync(join(f.paths.gatewaySecretsDir, name), "utf8") : undefined);
  try {
    // Listed: the source, its form, its accounts in this workspace.
    const listed = (await call("GET", `${at}/sources`)).body as SourceSummary[];
    expect(listed.map(({ id, label, pluginLabel, hosts, accounts }) => ({ id, label, pluginLabel, hosts, accounts: accounts.map((each) => each.id) }))).toEqual([{ id: "vault", label: "Vault", pluginLabel: "Vault plugin", hosts: ["api.vault-fixture.com", "uploads.vault-fixture.com"], accounts: ["acct-1", "acct-2"] }]);
    // Added by its form, its secret field handed to the plugin once and never answered or logged.
    const added = await call("POST", `${at}/sources/vault/accounts`, { flow: "form", fields: { name: "acct-3", secret: KEY } });
    expect([added.status, added.body]).toEqual([201, { account: "acct-3", label: "Vault acct-3" }]);
    expect(service.kept.get(`${FIXTURE.house}/acct-3`)).toBe(KEY);
    // A secret from it: by account, its hosts the source's unless named; filled from the source.
    const secret = await call("POST", `${at}/secrets`, { name: "gh", from: { source: "vault", account: "acct-3" }, env: "GH_TOKEN" });
    expect(secret.status).toBe(201);
    const views = (secret.body as { secrets: SecretView[] }).secrets;
    expect(views.find((each) => each.name === "gh")).toMatchObject({ hosts: ["api.vault-fixture.com", "uploads.vault-fixture.com"], credential: { last4: null, length: null, fingerprint: null }, source: { source: "vault", label: "Vault", account: "acct-3", accountLabel: "Vault acct-3" } });
    await waitFor(() => file("secret.work.gh")?.startsWith("vault-token-acct-3-") === true, 10_000);
    // A marker typed as a value, by POST or PATCH: refused (only Household writes one).
    for (const [method, path, body] of [["POST", `${at}/secrets`, { name: "typed", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"], env: "TYPED_TOKEN" }], ["PATCH", `${at}/secrets/gh`, { value: " household-source:vault:acct-1" }]] as const) {
      const refused = await call(method, path, body);
      expect([refused.status, JSON.stringify(refused.body)]).toEqual([400, expect.stringContaining("only Household writes one")]);
    }
    // A value and a source at once: refused.
    const both = await call("POST", `${at}/secrets`, { name: "both", value: "ghp_x-0123456789", from: { source: "vault", account: "acct-3" }, hosts: ["api.vault-fixture.com"], env: "BOTH_TOKEN" });
    expect(both.status).toBe(400);
    // Its hosts changed without a value: the marker is no typed value (its source's value goes only where both name).
    expect((await call("PATCH", `${at}/secrets/gh`, { hosts: ["api.vault-fixture.com", "github.com"] })).status).toBe(200);
    // Removing the account: refused while a secret names it, then through the plugin (what it kept deleted at once).
    const used = await call("DELETE", `${at}/sources/vault/accounts/acct-3`);
    expect([used.status, JSON.stringify(used.body)]).toEqual([400, expect.stringContaining("Vault account acct-3 is used by secret gh")]);
    expect(service.kept.has(`${FIXTURE.house}/acct-3`)).toBe(true);
    expect((await call("DELETE", `${at}/secrets/gh`)).status).toBe(200);
    expect((await call("DELETE", `${at}/sources/vault/accounts/acct-3`)).status).toBe(200);
    expect(service.kept.has(`${FIXTURE.house}/acct-3`)).toBe(false);
    expect(((await call("GET", `${at}/sources`)).body as SourceSummary[])[0]!.accounts.map((each) => each.id)).toEqual(["acct-1", "acct-2"]);
    // Off: its accounts are kept (unread), can't be added or removed, and a secret from it says why it gets nothing.
    expect((await call("POST", `${at}/secrets`, { name: "gh2", from: { source: "vault", account: "acct-1" }, env: "GH2_TOKEN" })).status).toBe(201);
    expect((await call("POST", "/api/plugins/vault/disable", {})).status).toBe(200);
    const off = (await call("GET", `${at}/sources`)).body as SourceSummary[];
    expect(off[0]).toMatchObject({ unavailable: "not available: needs plugin Vault plugin (off)", accounts: [] });
    expect(((await call("GET", `${at}/secrets`)).body as SecretView[]).find((each) => each.name === "gh2")!.source).toEqual({ source: "vault", label: "Vault plugin", account: "acct-1", unavailable: "not available: needs plugin Vault plugin (off)" });
    expect((await call("DELETE", `${at}/sources/vault/accounts/acct-1`)).status).toBe(400);
    expect((await call("POST", `${at}/sources/vault/accounts`, { fields: { name: "acct-4", secret: KEY } })).status).toBe(400);
    expect(service.accounts.get(FIXTURE.house)).toEqual(["acct-1", "acct-2"]);
    // The form's secret: in no answer, and in none of Household's lines.
    for (const part of [KEY, KEY.split("\n")[1]!]) {
      expect(answers.join("\n")).not.toContain(part);
      expect(f.lines.join("\n")).not.toContain(part);
    }
  } finally { await daemon.stop(); }
}, 60_000);

test("the API: a secret's variable under a harness's prefix is refused in the words bots get, naming the harness", async () => {
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [] } });
  try {
    for (const [method, path, body] of [
      ["POST", `/api/houses/${FIXTURE.house}/secrets`, { name: "x", value: "ghp_x-0123456789", hosts: ["api.example.com"], env: "CLAUDE_X" }],
      ["POST", `/api/houses/${FIXTURE.house}/secrets`, { name: "y", value: "ghp_x-0123456789", hosts: ["api.example.com"], env: "ANTHROPIC_FOO" }],
    ] as const) {
      const answer = (await f.api(method, path, body))!;
      expect(answer.status).toBe(400);
      const words = JSON.stringify(answer.body);
      expect(words).toMatch(/starts with (CLAUDE_|ANTHROPIC_), which harness [^:]+ keeps for itself: choose another variable/);
      expect(words).not.toContain("invalid config");
    }
    expect((await f.api("POST", `/api/houses/${FIXTURE.house}/secrets`, { name: "z", value: "ghp_x-0123456789", hosts: ["api.example.com"], env: "Z_TOKEN" }))!.status).toBe(201);
    const changed = (await f.api("PATCH", `/api/houses/${FIXTURE.house}/secrets/z`, { env: "CLAUDE_Z" }))!;
    expect([changed.status, JSON.stringify(changed.body)]).toEqual([400, expect.stringContaining("which harness")]);
  } finally { await daemon.stop(); }
}, 60_000);
