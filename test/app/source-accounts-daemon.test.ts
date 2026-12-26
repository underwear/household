import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceSummary } from "../../src/core/secret-sources";
import type { SecretView } from "../../src/app/web-views";
import { waitFor } from "../helpers";
import { vaultBundled, VaultService } from "../plugins/fixture-source";
import { claudeCodeBundled } from "../plugins/claude-code-kit";
import { FIXTURE, householdFixture } from "./household-fixture";

/*
 * The accounts of a plugin's credential source through the daemon's API (G2; the web admin and the CLI both call it):
 * listed per workspace, added by the source's form (its secret field never in an answer or a line), a secret added from
 * one of them (`from`, never a typed marker), the Secrets list saying where such a secret's value comes from, and an
 * account removed only once no secret names it, while its plugin is on.
 */

/** The query a removal of `account` carries: the workspace's revision and the account's version, as the list shows them now. */
/** Account `account` as an owner chooses it to add a secret from (the workspace's revision, the account's version). */
async function chosen(f: Awaited<ReturnType<typeof householdFixture>>, account: string) {
  const [source] = (await f.api("GET", `/api/houses/${FIXTURE.house}/sources`))!.body as SourceSummary[];
  return { source: "vault", revision: source!.revision, account, version: source!.accounts.find((each) => each.id === account)?.version ?? "none" };
}

async function seen(f: Awaited<ReturnType<typeof householdFixture>>, account: string): Promise<string> {
  const [source] = (await f.api("GET", `/api/houses/${FIXTURE.house}/sources`))!.body as SourceSummary[];
  return `?revision=${encodeURIComponent(source!.revision)}&version=${encodeURIComponent(source!.accounts.find((each) => each.id === account)?.version ?? "none")}`;
}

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
    const added = await call("POST", `${at}/sources/vault/accounts`, { revision: "0", flow: "form", fields: { name: "acct-3", secret: KEY } });
    expect([added.status, added.body]).toEqual([201, { account: "acct-3", label: "Vault acct-3" }]);
    expect(service.kept.get(`${FIXTURE.house}/acct-3`)).toBe(KEY);
    // A secret from it: by account, its hosts the source's unless named; filled from the source.
    const secret = await call("POST", `${at}/secrets`, { name: "gh", from: await chosen(f, "acct-3"), env: "GH_TOKEN" });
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
    const both = await call("POST", `${at}/secrets`, { name: "both", value: "ghp_x-0123456789", from: await chosen(f, "acct-3"), hosts: ["api.vault-fixture.com"], env: "BOTH_TOKEN" });
    expect(both.status).toBe(400);
    // Its hosts changed without a value: the marker is no typed value (its source's value goes only where both name).
    expect((await call("PATCH", `${at}/secrets/gh`, { hosts: ["api.vault-fixture.com", "github.com"] })).status).toBe(200);
    // Removing the account: refused while a secret names it, then through the plugin (what it kept deleted at once).
    // Without the owner's choice as seen (the workspace's revision, the account's version): refused, nothing removed.
    expect((await call("DELETE", `${at}/sources/vault/accounts/acct-3`)).status).toBe(400);
    const used = await call("DELETE", `${at}/sources/vault/accounts/acct-3${await seen(f, "acct-3")}`);
    expect([used.status, JSON.stringify(used.body)]).toEqual([400, expect.stringContaining("Vault account acct-3 is used by secret gh")]);
    expect(service.kept.has(`${FIXTURE.house}/acct-3`)).toBe(true);
    expect((await call("DELETE", `${at}/secrets/gh`)).status).toBe(200);
    expect((await call("DELETE", `${at}/sources/vault/accounts/acct-3${await seen(f, "acct-3")}`)).status).toBe(200);
    expect(service.kept.has(`${FIXTURE.house}/acct-3`)).toBe(false);
    expect(((await call("GET", `${at}/sources`)).body as SourceSummary[])[0]!.accounts.map((each) => each.id)).toEqual(["acct-1", "acct-2"]);
    // Off: its accounts are kept (unread), can't be added or removed, and a secret from it says why it gets nothing.
    expect((await call("POST", `${at}/secrets`, { name: "gh2", from: await chosen(f, "acct-1"), env: "GH2_TOKEN" })).status).toBe(201);
    expect((await call("POST", "/api/plugins/vault/disable", {})).status).toBe(200);
    const off = (await call("GET", `${at}/sources`)).body as SourceSummary[];
    expect(off[0]).toMatchObject({ unavailable: "not available: needs plugin Vault plugin (off)", accounts: [] });
    expect(((await call("GET", `${at}/secrets`)).body as SecretView[]).find((each) => each.name === "gh2")!.source).toEqual({ source: "vault", label: "Vault plugin", account: "acct-1", unavailable: "not available: needs plugin Vault plugin (off)" });
    expect((await call("DELETE", `${at}/sources/vault/accounts/acct-1?revision=0&version=x`)).status).toBe(400);
    expect((await call("POST", `${at}/sources/vault/accounts`, { revision: "0", fields: { name: "acct-4", secret: KEY } })).status).toBe(400);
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
  const daemon = await f.start({ plugins: { bundled: [claudeCodeBundled()] } });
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

test("the API: an account's removal and a secret from it run one after another, in either order: a saved secret is counted, a removed account is not there to name", async () => {
  const service = new VaultService();
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [vaultBundled(service)] } });
  const at = `/api/houses/${FIXTURE.house}`;
  try {
    // The secret first (from an account chosen earlier, queued behind an add held in the plugin); the removal of that
    // account asked meanwhile waits behind it, then finds the secret and refuses.
    expect((await f.api("POST", `${at}/sources/vault/accounts`, { revision: "0", fields: { name: "acct-3", secret: KEY } }))!.status).toBe(201);
    const from = await chosen(f, "acct-3");
    const removal = await seen(f, "acct-3");
    service.submitted.splice(0);
    let release!: () => void;
    service.hold = new Promise<void>((resolve) => { release = resolve; });
    const holding = f.api("POST", `${at}/sources/vault/accounts`, { revision: "0", fields: { name: "acct-4", secret: KEY } });
    await waitFor(() => service.submitted.length === 1, 10_000);
    const adding = f.api("POST", `${at}/secrets`, { name: "gh", from, env: "GH_TOKEN" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const removing = f.api("DELETE", `${at}/sources/vault/accounts/acct-3${removal}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    service.hold = undefined;
    expect((await holding)!.status).toBe(201);
    expect((await adding)!.status).toBe(201);
    const refused = (await removing)!;
    expect([refused.status, JSON.stringify(refused.body)]).toEqual([400, expect.stringContaining("Vault account acct-3 is used by secret gh")]);
    expect(service.accounts.get(FIXTURE.house)).toContain("acct-3");
    // The removal first (its disconnect held); the secret asked meanwhile waits, then finds no account and refuses.
    const naming2 = await chosen(f, "acct-2");
    const removal2 = await seen(f, "acct-2");
    let letGo!: () => void;
    service.disconnectHold = new Promise<void>((resolve) => { letGo = resolve; });
    const removing2 = f.api("DELETE", `${at}/sources/vault/accounts/acct-2${removal2}`);
    await waitFor(() => service.disconnects.includes(`${FIXTURE.house}/acct-2`), 10_000);
    const naming = f.api("POST", `${at}/secrets`, { name: "gh2", from: naming2, env: "GH2_TOKEN" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    letGo();
    service.disconnectHold = undefined;
    expect((await removing2)!.status).toBe(200);
    const late = (await naming)!;
    expect([late.status, JSON.stringify(late.body)]).toEqual([400, expect.stringContaining("no Vault account acct-2 in workspace work")]);
    expect(((await f.api("GET", `${at}/secrets`))!.body as SecretView[]).map((each) => each.name)).not.toContain("gh2");
  } finally { await daemon.stop(); }
}, 60_000);

test("the API: a secret saved long ago on a variable a harness sets can still be edited and rotated; only an edit that brings such a variable is refused, naming the harness", async () => {
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [claudeCodeBundled()] } });
  try {
    // As household.yaml has it from before the rule (written by hand).
    const text = readFileSync(f.paths.configFile, "utf8").replace(/\n  work:\n/, "\n  work:\n    secrets:\n      telemetry: {value: ghp_old-value-0123456789, hosts: [api.example.com], env: DISABLE_TELEMETRY}\n");
    writeFileSync(f.paths.configFile, text);
    await f.reload();
    const at = `/api/houses/${FIXTURE.house}/secrets/telemetry`;
    expect((await f.api("PATCH", at, { note: "kept", env: "DISABLE_TELEMETRY" }))!.status).toBe(200);
    expect((await f.api("PATCH", at, { value: "ghp_new-value-0123456789", env: "DISABLE_TELEMETRY" }))!.status).toBe(200);
    const moved = (await f.api("PATCH", at, { env: "CLAUDE_TELEMETRY" }))!;
    expect([moved.status, JSON.stringify(moved.body)]).toEqual([400, expect.stringContaining("which harness")]);
  } finally { await daemon.stop(); }
}, 60_000);

test("G1 v4.1: a workspace deleted and made again under its name since the config was applied: its new secrets are never merged into what its earlier namesake's bots still run with; a full reload places them", async () => {
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [] } });
  const gateway = f.gateway as unknown as { reconcile: (specs: unknown, keys: { pets: { house: string; credentials: { secret: string }[] }[] }, access: unknown) => Promise<unknown> };
  const reconcile = gateway.reconcile.bind(f.gateway);
  const seen: string[][] = [];
  gateway.reconcile = async (specs, keys, access) => {
    seen.push(keys.pets.filter((pet) => pet.house === FIXTURE.house).flatMap((pet) => pet.credentials.map((rule) => rule.secret)));
    return reconcile(specs, keys, access);
  };
  try {
    // As a deletion and a creation through Household leave its records (the config applied before them).
    const { Database } = await import("bun:sqlite");
    const db = new Database(f.paths.database);
    db.run("INSERT INTO source_revisions (house, revision) VALUES (?, 'made-again') ON CONFLICT (house) DO UPDATE SET revision = 'made-again'", [FIXTURE.house]);
    db.close();
    const before = seen.length;
    expect((await f.api("POST", `/api/houses/${FIXTURE.house}/secrets`, { name: "fresh", value: "ghp_fresh-0123456789", hosts: ["api.example.com"], env: "FRESH_TOKEN" }))!.status).toBe(201);
    await waitFor(() => seen.length >= before + 2, 10_000);
    // The secrets' apply gave the earlier bots none of it; the full reload it queued then placed it.
    expect(seen[before]).not.toContain("secret.work.fresh");
    expect(seen.slice(before + 1).some((rules) => rules.includes("secret.work.fresh"))).toBe(true);
  } finally {
    gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 60_000);

test("M13: a removal of a workspace's accounts that stops half-way says exactly what was removed, what failed, what is left and which live secrets broke; nothing is deleted", async () => {
  const service = new VaultService();
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [vaultBundled(service)] } });
  const at = `/api/houses/${FIXTURE.house}`;
  try {
    expect((await f.api("POST", `${at}/secrets`, { name: "gh", from: await chosen(f, "acct-1"), env: "GH_TOKEN" }))!.status).toBe(201);
    service.failDisconnect = `${FIXTURE.house}/acct-2`;
    const view = (await f.api("GET", `${at}/source-accounts`))!.body as { revision: string; consent: string };
    const answer = (await f.api("DELETE", `${at}?files=keep&accounts=remove&revision=${encodeURIComponent(view.revision)}&consent=${encodeURIComponent(view.consent)}`))!;
    expect(answer.status).toBe(409);
    const body = answer.body as { error: string; outcome: unknown };
    expect(body.outcome).toEqual({
      removed: [{ source: "vault", account: "acct-1" }],
      failed: { source: "vault", account: "acct-2", why: expect.stringContaining("its credential source's disconnect failed") },
      left: { sources: [{ source: "vault", label: "Vault", plugin: "vault", accounts: [{ id: "acct-2", account: "Vault acct-2" }] }], unknown: [] },
      broken: ["gh"],
    });
    expect(body.error).toMatch(/^removed vault acct-1; vault acct-2 could not be removed: plugin Vault plugin: its credential source's disconnect failed \(ref [0-9a-f]+\); secret gh now names an account that is gone; workspace work was not deleted$/);
    expect(((await f.api("GET", "/api/houses"))!.body as { name: string }[]).map((each) => each.name)).toContain(FIXTURE.house);
  } finally { await daemon.stop(); }
}, 60_000);

test("M25/mb: behind a reload under way, a workspace's deletion that would remove accounts is refused before anything is done (one that removes none queues behind it); after the edit, a reload that fails or is slow keeps what was removed of its accounts beside its warning", async () => {
  const service = new VaultService();
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [vaultBundled(service)] } });
  const at = `/api/houses/${FIXTURE.house}`;
  const gateway = f.gateway as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> };
  const reconcile = gateway.reconcile.bind(f.gateway);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let mode: "stall" | "reject" | undefined = "stall";
  let stalled = false;
  gateway.reconcile = async (...args: unknown[]) => {
    if (mode === "stall" && !stalled) { stalled = true; await gate; }
    if (mode === "reject") throw new Error("the gateway is not reachable");
    return reconcile(...args);
  };
  const view = async () => (await f.api("GET", `${at}/source-accounts`))!.body as { revision: string; consent: string };
  const deletion = async () => { const v = await view(); return f.api("DELETE", `${at}?files=keep&accounts=remove&revision=${encodeURIComponent(v.revision)}&consent=${encodeURIComponent(v.consent)}`); };
  try {
    // A workspace with no accounts, to delete behind the reload.
    expect((await f.api("POST", "/api/houses", { name: "spare" }))!.status).toBe(201);
    // A reload held: refused up front (past a short wait), nothing removed.
    const slow = f.reload().catch(() => undefined);
    await waitFor(() => stalled, 10_000);
    const busy = (await deletion())!;
    expect([busy.status, JSON.stringify(busy.body)]).toEqual([400, expect.stringContaining("Household is applying a change now")]);
    expect(service.disconnects).toEqual([]);
    // One that removes no account (none there, or kept as orphans): queued behind it, as any removal is.
    const spare = (await f.api("DELETE", "/api/houses/spare?files=keep"))!;
    expect([spare.status, spare.body]).toEqual([202, { queued: true }]);
    const kept = (await f.api("DELETE", "/api/houses/play?files=keep&accounts=keep"))!;
    expect([kept.status, kept.body]).toEqual([202, { queued: true }]);
    expect(service.disconnects).toEqual([]);
    release();
    await slow;
    // The reload after the edit refused at once: saved, the accounts removed said beside the warning.
    mode = "reject";
    const rejected = (await deletion())!;
    expect(rejected.status).toBe(500);
    expect((rejected.body as { error: string }).error).toBe("saved in household.yaml, but the daemon could not apply it: see its log; credential source accounts removed: vault acct-1, vault acct-2");
    expect(service.accounts.get(FIXTURE.house)).toEqual([]);
  } finally {
    release();
    gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 60_000);

test("mb: a workspace whose accounts were removed, a reload then held past the wait: not deleted (never a wait without end), and the answer says which accounts were removed and to try again", async () => {
  const service = new VaultService();
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [vaultBundled(service)] } });
  const at = `/api/houses/${FIXTURE.house}`;
  const gateway = f.gateway as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> };
  const reconcile = gateway.reconcile.bind(f.gateway);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    const v = (await f.api("GET", `${at}/source-accounts`))!.body as { revision: string; consent: string };
    gateway.reconcile = async (...args: unknown[]) => { await gate; return reconcile(...args); };
    const answer = (await f.api("DELETE", `${at}?files=keep&accounts=remove&revision=${encodeURIComponent(v.revision)}&consent=${encodeURIComponent(v.consent)}`))!;
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ error: "removed vault acct-1, vault acct-2; workspace work was not deleted: Household is applying a change now; try again in a moment", outcome: { removed: [{ source: "vault", account: "acct-1" }, { source: "vault", account: "acct-2" }] } });
    expect(service.accounts.get(FIXTURE.house)).toEqual([]);
    expect(((await f.api("GET", "/api/houses"))!.body as { name: string }[]).map((each) => each.name)).toContain(FIXTURE.house);
  } finally {
    release();
    gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 60_000);

test("M24: a list read while an account and its secret are being added waits for them, and names the secret just saved", async () => {
  const service = new VaultService();
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [vaultBundled(service)] } });
  const at = `/api/houses/${FIXTURE.house}`;
  try {
    let release!: () => void;
    service.hold = new Promise<void>((resolve) => { release = resolve; });
    const adding = f.api("POST", `${at}/secrets`, { name: "gh", from: { source: "vault", revision: "0", fields: { name: "acct-3", secret: KEY } }, env: "GH_TOKEN" });
    await waitFor(() => service.submitted.length === 1, 10_000);
    const listing = f.api("GET", `${at}/sources`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    service.hold = undefined;
    expect((await adding)!.status).toBe(201);
    const [source] = (await listing)!.body as SourceSummary[];
    expect(source!.accounts.find((each) => each.id === "acct-3")!.secrets).toEqual(["gh"]);
  } finally { await daemon.stop(); }
}, 60_000);
