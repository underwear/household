import { expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SecretView } from "../../src/app/web-views";
import type { AccountsOutcome, SourceSummary, WorkspaceAccountsView } from "../../src/core/secret-sources";
import { ScoutSecretAccess } from "../../src/app/scout-secret-access";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { keyParts } from "../../src/plugins/github-app/jwt.ts";
import { TABLE } from "../../src/plugins/github-app/store.ts";
import { Database } from "bun:sqlite";
import { tempDir, waitFor } from "../helpers";
import { ensureCertificates } from "../../src/infra/certificates";
import { APP_ID, appKey, GitHubFake, githubAppBundled, INSTALLATION } from "../plugins/github-app-kit";
import { FIXTURE, householdFixture } from "./household-fixture";
import { householdConfig } from "../../src/app/kinds";
import { callControl } from "../../src/infra/control-socket";
import type { StatusReport } from "../../src/app/daemon";
import { orphanedSourceFindings } from "../../src/app/doctor";

/*
 * The GitHub App plugin through the daemon (p4-design.md §5.3, D-77), GitHub a fake in memory under `ctx.net`'s rules:
 * off by default and saying so; turned on, an installation added through the API (its key in no answer, no line, no VM),
 * a secret from it filled by the gateway on GitHub's hosts only; turned off, failed or removed, its values withdrawn at
 * once and its data kept. Beside it the regression rows (D-77): a personal GitHub token saved as a literal secret fills
 * on its hosts byte for byte as before, its file and its rules the same, with the plugin off, on, failed and removed.
 */

const LITERAL = "ghp_personalTokenOfTheOwner0123456789abcd";
const PLUGIN = "GitHub App";

test("the daemon: the GitHub App off by default, then a secret from one of its installations filled by the gateway; withdrawn when it is off, failed or removed; a personal token beside it never changes; the key, its JWTs and its tokens nowhere", async () => {
  const github = new GitHubFake();
  const { pem } = appKey();
  github.installations.set(INSTALLATION, { appId: APP_ID, publicKey: createPublicKey(pem), login: "acme" });
  const f = await householdFixture();
  const extra = { plugins: { bundled: [githubAppBundled()] }, outbound: github.outbound() };
  const daemon = await f.start(extra);
  const at = `/api/houses/${FIXTURE.house}`;
  const answers: string[] = [];
  const call = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown) => {
    const answer = (await f.api(method, path, body ?? (method === "POST" ? {} : undefined)))!;
    answers.push(JSON.stringify(answer.body));
    return answer;
  };
  const dir = f.paths.gatewaySecretsDir;
  const file = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : undefined);
  const rules = () => f.gateway.policy.keys?.find((each) => each.house === FIXTURE.house && each.pet === FIXTURE.bot)?.credentials ?? [];
  const literalRule = () => JSON.stringify(rules().filter((rule) => rule.secret === "secret.work.github"));
  /** The personal token's file and rules, as main places them: compared again in every state of the plugin. */
  let literal = "";
  const sameLiteral = () => {
    expect(file("secret.work.github")).toBe(LITERAL);
    expect(literalRule()).toBe(literal);
  };
  try {
    // The personal token, as the owner has always saved it (the GitHub preset's hosts).
    expect((await call("POST", `${at}/secrets`, { name: "github", value: LITERAL, hosts: ["github.com", "api.github.com", "uploads.github.com", "raw.githubusercontent.com"], env: "GITHUB_TOKEN" })).status).toBe(201);
    await waitFor(() => file("secret.work.github") === LITERAL, 10_000);
    literal = literalRule();
    expect(JSON.parse(literal)).toEqual(["github.com", "api.github.com", "uploads.github.com", "raw.githubusercontent.com"].map((host) => ({ target: { host, port: 443 }, header: "authorization", prefix: "", secret: "secret.work.github", strip: [], match: "household-secret-github" })));
    // Off by default, and said so.
    const off = (await call("GET", `${at}/sources`)).body as SourceSummary[];
    expect(off).toEqual([expect.objectContaining({ id: "github-app", label: PLUGIN, unavailable: `not available: needs plugin ${PLUGIN} (off); its accounts' data (private keys included) is kept`, accounts: [] })]);
    expect((await call("POST", `${at}/sources/github-app/accounts`, { revision: "0", fields: { appId: APP_ID } })).status).toBe(400);
    sameLiteral();
    // On.
    expect((await call("POST", "/api/plugins/github-app/enable")).status).toBe(200);
    await waitFor(() => f.lines.some((line) => line.includes(`plugin ${PLUGIN} (github-app 1.0.0) is on`)), 10_000);
    sameLiteral();
    // An installation added by its form, then a secret from it.
    const revision = ((await call("GET", `${at}/sources`)).body as SourceSummary[])[0]!.revision;
    const added = await call("POST", `${at}/sources/github-app/accounts`, { revision, flow: "form", fields: { appId: APP_ID, installationId: INSTALLATION, privateKey: pem, repositories: "web", permissions: "contents:read" } });
    expect([added.status, added.body]).toEqual([201, { account: INSTALLATION, label: `acme (installation ${INSTALLATION})` }]);
    const version = ((await call("GET", `${at}/sources`)).body as SourceSummary[])[0]!.accounts[0]!.version;
    const secret = await call("POST", `${at}/secrets`, { name: "gh", from: { source: "github-app", revision, account: INSTALLATION, version }, env: "GH_TOKEN" });
    expect(secret.status).toBe(201);
    expect((secret.body as { secrets: SecretView[] }).secrets.find((each) => each.name === "gh")!.source).toEqual({ source: "github-app", label: PLUGIN, account: INSTALLATION, accountLabel: `acme (installation ${INSTALLATION})` });
    // One of the tokens GitHub minted (the add's proof mints one too, dropped once the account settles).
    await waitFor(() => file("secret.work.gh") !== undefined && file("secret.work.gh") === GitHubFake.token(github.minted), 10_000);
    const first = file("secret.work.gh")!;
    // Filled by managed rules on GitHub's four hosts (the source's, as the secret took them), only where its placeholder stands.
    expect(rules().filter((rule) => rule.match === "household-secret-gh")).toEqual(["api.github.com", "github.com", "uploads.github.com", "codeload.github.com"].map((host) => ({ target: { host, port: 443 }, header: "authorization", prefix: "", secret: "secret.work.gh", strip: [], match: "household-secret-gh", managed: true, binding: expect.any(String) })));
    sameLiteral();
    // Never a VM's: the bot's VM holds no key, token or marker; a scout's in-VM key is never this secret's value.
    const vm = JSON.stringify([...f.runtime.containers.values()]);
    for (const part of [...keyParts(pem), first, "household-source:"]) expect(vm).not.toContain(part);
    const house = (await f.config.load()).houses.find((each) => each.name === FIXTURE.house)!;
    // Nor may a scout name it: a credential source's secret is never eligible, even with "Scouts may use" recorded.
    const access = new ScoutSecretAccess(new SqliteStore(":memory:"));
    const gh = house.secrets!.find((each) => each.name === "gh")!;
    access.set(house.name, gh, true);
    expect(access.eligible(house.name, "gh", gh)).toEqual({ ok: false, reason: "gh comes from a credential source, which scouts never use" });
    // The gateway's files: no key, no marker.
    for (const name of readdirSync(dir)) {
      const text = readFileSync(join(dir, name), "utf8");
      expect(text).not.toContain("household-source:");
      for (const part of keyParts(pem)) expect(text).not.toContain(part);
    }
    // Off: withdrawn at once; its accounts kept (said so); on again, the same account, a fresh token.
    expect((await call("POST", "/api/plugins/github-app/disable")).status).toBe(200);
    expect(file("secret.work.gh")).toBeUndefined();
    sameLiteral();
    expect(((await call("GET", `${at}/secrets`)).body as SecretView[]).find((each) => each.name === "gh")!.source!.unavailable).toBe(`not available: needs plugin ${PLUGIN} (off); its accounts' data (private keys included) is kept`);
    expect((await call("POST", "/api/plugins/github-app/enable")).status).toBe(200);
    await waitFor(() => file("secret.work.gh") !== undefined && file("secret.work.gh") !== first && file("secret.work.gh") === GitHubFake.token(github.minted), 10_000);
    expect(((await call("GET", `${at}/sources`)).body as SourceSummary[])[0]!.accounts.map((each) => each.id)).toEqual([INSTALLATION]);
    // Failed: withdrawn at once.
    await daemon.strayError("github-app", "abcd1234");
    expect(file("secret.work.gh")).toBeUndefined();
    sameLiteral();
    await f.reload();
    sameLiteral();
  } finally { await daemon.stop(); }
  // Removed (a Household without the plugin): the personal token as it was; the App's secret refused, never sent unfilled.
  const without = await f.start({ plugins: { bundled: [] } });
  try {
    await waitFor(() => rules().length > 0, 10_000);
    sameLiteral();
    expect(file("secret.work.gh")).toBeUndefined();
    expect(rules().filter((rule) => rule.match === "household-secret-gh").every((rule) => rule.managed === true)).toBe(true);
    expect(((await call("GET", `${at}/secrets`)).body as SecretView[]).find((each) => each.name === "gh")!.source!.unavailable).toBe("not available: no plugin installed provides github-app");
    // Its data kept, unread: the account and its key still in its table.
    const db = new Database(f.paths.database, { readonly: true });
    try { expect(db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${TABLE}`).get()!.n).toBe(1); } finally { db.close(); }
  } finally { await without.stop(); }
  // The gate: the key (whole, each line, its body on one line), every JWT and every token GitHub gave are in no API
  // answer, no line Household wrote, and not in its event log.
  const jwts = github.received.map((each) => each.headers.authorization!.slice("Bearer ".length));
  expect(jwts.length).toBeGreaterThan(0);
  const tokens = Array.from({ length: github.minted }, (_, n) => GitHubFake.token(n + 1));
  const written = [answers.join("\n"), f.lines.join("\n"), existsSync(f.paths.eventLog) ? readFileSync(f.paths.eventLog, "utf8") : ""];
  for (const part of [pem, ...keyParts(pem), ...jwts, ...tokens]) for (const text of written) expect(text).not.toContain(part);
}, 90_000);

/** A daemon with the GitHub App on, GitHub faked; helpers for its API and the plugin's table. */
async function appOn() {
  const github = new GitHubFake();
  const { pem } = appKey();
  github.installations.set(INSTALLATION, { appId: APP_ID, publicKey: createPublicKey(pem), login: "acme" });
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [githubAppBundled()] }, outbound: github.outbound() });
  const ok = async (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
    const answer = (await f.api(method, path, body ?? (method === "POST" ? {} : undefined)))!;
    if (answer.status >= 300) throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const rows = (house: string) => {
    const db = new Database(f.paths.database, { readonly: true });
    try { return db.query<{ n: number }, [string]>(`SELECT count(*) AS n FROM ${TABLE} WHERE workspace = ?`).get(house)!.n; } finally { db.close(); }
  };
  const accounts = async (house: string) => ((await ok("GET", `/api/houses/${house}/sources`)) as SourceSummary[])[0]!.accounts.map((each) => each.id);
  /** The workspace's revision as a form opened now would carry it. */
  const rev = async (house: string) => ((await ok("GET", `/api/houses/${house}/sources`)) as SourceSummary[])[0]!.revision;
  const form = { appId: APP_ID, installationId: INSTALLATION, privateKey: pem };
  /** An installation added to `house` as the admin adds it (its revision from the form's list). */
  const add = async (house: string, fields: Record<string, unknown> = form) => ok("POST", `/api/houses/${house}/sources/github-app/accounts`, { revision: await rev(house), fields });
  /** The version of `house`'s installation `account`, as the list shows it now. */
  const version = async (house: string, account = INSTALLATION) => ((await ok("GET", `/api/houses/${house}/sources`)) as SourceSummary[])[0]!.accounts.find((each) => each.id === account)!.version;
  /** An installation's narrowing changed, the only way there is: removed (its version as listed now), then added again. */
  const change = async (house: string, fields: Record<string, unknown>, account = INSTALLATION) => {
    await ok("DELETE", `/api/houses/${house}/sources/github-app/accounts/${account}?revision=${encodeURIComponent(await rev(house))}&version=${encodeURIComponent(await version(house, account))}`);
    return add(house, { ...form, installationId: account, ...fields });
  };
  await ok("POST", "/api/plugins/github-app/enable");
  await waitFor(() => f.lines.some((line) => line.includes(`plugin ${PLUGIN} (github-app 1.0.0) is on`)), 10_000);
  return { f, daemon, ok, rows, accounts, rev, add, change, version, github, pem, form };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the daemon: no config read deletes an account: a blank, missing or truncated household.yaml, and a slow reload that read it before a new workspace, leave every account; once restored, all are there", async () => {
  const { f, daemon, ok, rows, accounts, add } = await appOn();
  const gateway = f.gateway as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> };
  const reconcile = gateway.reconcile.bind(f.gateway);
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await add("lab");
    const good = readFileSync(f.paths.configFile, "utf8");
    for (const broken of ["", undefined, "houses:\n", good.slice(0, Math.floor(good.length / 3))]) {
      if (broken === undefined) rmSync(f.paths.configFile); else writeFileSync(f.paths.configFile, broken);
      await f.reload().catch(() => undefined); // a config that can't be read: the reload says so, and decides nothing
      await pause(100);
      expect(rows("lab")).toBe(1);
    }
    writeFileSync(f.paths.configFile, good);
    await f.reload();
    expect(await accounts("lab")).toEqual([INSTALLATION]);
    // A reload stalled after its read while a workspace and its account are made: the account stays.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let stalled = false;
    gateway.reconcile = async (...args: unknown[]) => { if (!stalled) { stalled = true; await gate; } return reconcile(...args); };
    const slow = f.reload();
    await waitFor(() => stalled, 10_000);
    await ok("POST", "/api/houses", { name: "fresh" });
    await add("fresh");
    release();
    await slow;
    await pause(200);
    expect(rows("fresh")).toBe(1);
    expect(f.lines.some((line) => line.includes("deleted workspace"))).toBe(false);
  } finally {
    gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 90_000);

test("the daemon: a workspace removed from household.yaml by hand keeps its accounts, listed as orphans (status, doctor, the admin's list), and deleted only when pruned on their consent", async () => {
  const { f, daemon, ok, rows, add } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await add("lab");
    await householdConfig(f.paths.configFile).deleteHouse("lab");
    // Status reads household.yaml as it is now (Opus 6): an orphan before any reload applied the edit.
    expect((await callControl<StatusReport>(f.paths.socket, "/status"))!.orphanedSourceAccounts).toEqual([expect.stringContaining("workspace lab is no longer in the config")]);
    await f.reload();
    expect(rows("lab")).toBe(1);
    const status = await callControl<StatusReport>(f.paths.socket, "/status");
    expect(status!.orphanedSourceAccounts).toEqual([`workspace lab is no longer in the config, but credential sources keep ${PLUGIN}: account ${INSTALLATION}: delete them with house secret source prune lab (a workspace of that name can't be created through Household meanwhile; add it back by hand to keep them)`]);
    expect(orphanedSourceFindings(status!)).toHaveLength(1);
    const [orphan] = await ok("GET", "/api/sources/orphans") as WorkspaceAccountsView[];
    expect(orphan).toEqual({ house: "lab", revision: expect.any(String), consent: expect.any(String), sources: [{ source: "github-app", label: PLUGIN, plugin: "github-app", accounts: [{ id: INSTALLATION, account: `acme (installation ${INSTALLATION})` }] }], unknown: [] });
    // Through Household, the name can't be made again meanwhile.
    const refused = (await f.api("POST", "/api/houses", { name: "lab" }))!;
    expect([refused.status, JSON.stringify(refused.body)]).toEqual([400, expect.stringContaining("a workspace named lab was deleted keeping its accounts of GitHub App: prune them first")]);
    // Whatever creates it through the running Household's store (setup, the API, any other path): the store's own edit asks.
    await expect(f.config.createHouse("lab")).rejects.toThrow("a workspace named lab was deleted keeping its accounts of GitHub App: prune them first");
    // A prune without its consent, or with another: refused, nothing deleted.
    expect((await f.api("DELETE", "/api/sources/orphans/lab"))!.status).toBe(400);
    expect((await f.api("DELETE", "/api/sources/orphans/lab?consent=another"))!.status).toBe(409);
    // Made again by hand before it is pruned: the documented continuity, so nothing is pruned for it.
    await householdConfig(f.paths.configFile).createHouse("lab");
    await f.reload();
    const kept = (await f.api("DELETE", `/api/sources/orphans/lab?consent=${encodeURIComponent(orphan!.consent)}`))!;
    expect([kept.status, JSON.stringify(kept.body)]).toEqual([400, expect.stringContaining("workspace lab is in the config")]);
    expect(rows("lab")).toBe(1);
    // A config that can't tell (blank): refused, nothing deleted.
    const good = readFileSync(f.paths.configFile, "utf8");
    await householdConfig(f.paths.configFile).deleteHouse("lab");
    const removed = readFileSync(f.paths.configFile, "utf8");
    writeFileSync(f.paths.configFile, "");
    const blank = (await f.api("DELETE", `/api/sources/orphans/lab?consent=${encodeURIComponent(orphan!.consent)}`))!;
    expect([blank.status, JSON.stringify(blank.body)]).toEqual([400, expect.stringContaining("Household won't prune on a read that can't tell")]);
    expect(rows("lab")).toBe(1);
    expect(good).not.toBe(removed);
    // Removed again, then pruned on its consent: exactly that account deleted; then the name may be made again.
    writeFileSync(f.paths.configFile, removed);
    await f.reload();
    expect(await ok("DELETE", `/api/sources/orphans/lab?consent=${encodeURIComponent(orphan!.consent)}`)).toEqual({ removed: [{ source: "github-app", account: INSTALLATION }] });
    expect(rows("lab")).toBe(0);
    expect(await ok("GET", "/api/sources/orphans")).toEqual([]);
    expect((await f.api("POST", "/api/houses", { name: "lab" }))!.status).toBe(201);
    // M14: records that can't be read (a newer Household's): orphans unavailable, never none, and said in status.
    const db = new Database(f.paths.database);
    db.run("UPDATE owner_versions SET version = version + 1 WHERE owner = 'source-host'");
    try {
      const unavailable = (await f.api("GET", "/api/sources/orphans"))!;
      expect([unavailable.status, JSON.stringify(unavailable.body)]).toEqual([400, expect.stringContaining("Household's records of credential sources' accounts can't be read now")]);
      expect((await callControl<StatusReport>(f.paths.socket, "/status"))!.orphanedSourceAccounts).toEqual([expect.stringContaining("credential source accounts of workspaces not in household.yaml can't be listed now")]);
    } finally { db.run("UPDATE owner_versions SET version = version - 1 WHERE owner = 'source-host'"); db.close(); }
  } finally { await daemon.stop(); }
}, 60_000);

test("the daemon: a workspace with App accounts is never deleted as it is: removed first on their exact consent (keys and all), or kept as orphans, which keep its name from being made again until pruned", async () => {
  const { f, daemon, ok, rows, accounts, add, change, rev, form, pem } = await appOn();
  const view = async (house: string) => await ok("GET", `/api/houses/${house}/source-accounts`) as WorkspaceAccountsView;
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await add("lab");
    // As it is: refused, naming them and how.
    const plain = (await f.api("DELETE", "/api/houses/lab?files=keep"))!;
    expect(plain.status).toBe(409);
    expect((plain.body as { error: string }).error).toBe("workspace lab still has credential source accounts: remove them first (house workspace delete lab --remove-accounts, or the delete dialog), or delete it keeping them as orphans (--keep-accounts): nothing was deleted");
    // Which ones: once, from the outcome (each client says it).
    expect((plain.body as { outcome: AccountsOutcome }).outcome.left).toEqual({ sources: [{ source: "github-app", label: PLUGIN, plugin: "github-app", accounts: [{ id: INSTALLATION, account: `acme (installation ${INSTALLATION})` }] }], unknown: [] });
    expect(rows("lab")).toBe(1);
    // Reviewed, then changed (removed and added again, narrower) before the removal: refused, nothing removed. Added
    // again as it is: refused, saying how to change it.
    const reviewed = await view("lab");
    expect(reviewed.sources).toEqual([{ source: "github-app", label: PLUGIN, plugin: "github-app", accounts: [{ id: INSTALLATION, account: `acme (installation ${INSTALLATION})` }] }]);
    const readded = (await f.api("POST", "/api/houses/lab/sources/github-app/accounts", { revision: await rev("lab"), fields: form }))!;
    expect([readded.status, JSON.stringify(readded.body)]).toEqual([400, expect.stringContaining("is already connected in workspace lab: to change it (its key, repositories or permissions), remove the secrets that use it and the installation, then add it again")]);
    await change("lab", { repositories: "web" });
    const stale = (await f.api("DELETE", `/api/houses/lab?files=keep&accounts=remove&revision=${encodeURIComponent(reviewed.revision)}&consent=${encodeURIComponent(reviewed.consent)}`))!;
    expect([stale.status, (stale.body as { outcome: unknown }).outcome]).toEqual([409, { removed: [] }]);
    expect(rows("lab")).toBe(1);
    // As they are now: removed, then deleted; the answer says exactly which.
    const now = await view("lab");
    const done = (await f.api("DELETE", `/api/houses/lab?files=keep&accounts=remove&revision=${encodeURIComponent(now.revision)}&consent=${encodeURIComponent(now.consent)}`))!;
    expect([done.status, (done.body as { accounts?: unknown }).accounts]).toEqual([200, { removed: [{ source: "github-app", account: INSTALLATION }] }]);
    expect(rows("lab")).toBe(0);
    // Made again: none of them, and nothing blocks it.
    expect((await f.api("POST", "/api/houses", { name: "lab" }))!.status).toBe(201);
    expect(await accounts("lab")).toEqual([]);
    // Its plugin off: its accounts can't be listed: refused (turn it on, or keep them); kept as orphans on the owner's word.
    await ok("POST", "/api/houses", { name: "den" });
    await add("den");
    await ok("POST", "/api/plugins/github-app/disable");
    const off = (await f.api("DELETE", "/api/houses/den?files=keep"))!;
    expect([off.status, (off.body as { error: string }).error]).toEqual([409, expect.stringContaining("turn plugin github-app on")]);
    expect((await f.api("DELETE", "/api/houses/den?files=keep&accounts=keep"))!.status).toBe(200);
    expect(rows("den")).toBe(1);
    const again = (await f.api("POST", "/api/houses", { name: "den" }))!;
    expect([again.status, (again.body as { error: string }).error]).toEqual([400, expect.stringContaining("a workspace named den was deleted keeping its accounts of GitHub App: prune them first")]);
    // On again: still kept (nothing deleted as it comes on), listed, pruned on their consent; then the name is free.
    await ok("POST", "/api/plugins/github-app/enable");
    await waitFor(() => f.lines.filter((line) => line.includes(`plugin ${PLUGIN} (github-app 1.0.0) is on`)).length >= 2, 10_000);
    expect(rows("den")).toBe(1);
    const [orphan] = await ok("GET", "/api/sources/orphans") as WorkspaceAccountsView[];
    expect(orphan!.house).toBe("den");
    expect(await ok("DELETE", `/api/sources/orphans/den?consent=${encodeURIComponent(orphan!.consent)}`)).toEqual({ removed: [{ source: "github-app", account: INSTALLATION }] });
    expect((await f.api("POST", "/api/houses", { name: "den" }))!.status).toBe(201);
    expect(await accounts("den")).toEqual([]);
    const db = new Database(f.paths.database, { readonly: true });
    try { expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM source_houses").get()!.n).toBe(0); } finally { db.close(); }
    // Every account deleted: the key is in neither the database's file nor its log (secure_delete, then a checkpoint).
    for (const file of [f.paths.database, `${f.paths.database}-wal`]) {
      const bytes = existsSync(file) ? readFileSync(file).toString("latin1") : "";
      for (const part of keyParts(pem)) expect([file, bytes.includes(part)]).toEqual([file, false]);
    }
  } finally { await daemon.stop(); }
}, 90_000);

test("the daemon: requests bound to the workspace as the owner saw it: a form opened before a deletion and a creation of its name, a DELETE queued behind another, an old revision: refused, nothing done to what the name is now", async () => {
  const { f, daemon, ok, rows, rev, add, change, form, github } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    // A form opened (its revision), then the workspace deleted (empty) and made again under its name.
    const opened = await rev("lab");
    await ok("DELETE", "/api/houses/lab?files=keep");
    await ok("POST", "/api/houses", { name: "lab" });
    const mints = github.mints().length;
    for (const [path, body] of [
      ["/api/houses/lab/sources/github-app/accounts", { revision: opened, fields: form }],
      ["/api/houses/lab/secrets", { name: "gh", env: "GH_TOKEN", from: { source: "github-app", revision: opened, fields: form } }],
    ] as const) {
      const refused = (await f.api("POST", path, body))!;
      expect([refused.status, JSON.stringify(refused.body)]).toEqual([409, expect.stringContaining("workspace lab was deleted or made again since this was asked: nothing was done")]);
    }
    expect(github.mints().length).toBe(mints);
    expect(rows("lab")).toBe(0);
    // H10: a Remove confirmation open across a change of the account (removed and added again), and across a remade workspace: refused, nothing removed.
    await add("lab");
    const listed = ((await ok("GET", "/api/houses/lab/sources")) as SourceSummary[])[0]!;
    const chosen = `?revision=${encodeURIComponent(listed.revision)}&version=${encodeURIComponent(listed.accounts[0]!.version)}`;
    await change("lab", { repositories: "web" });
    // A secret from the account as chosen before its change (M19): refused, nothing saved.
    const staleSecret = (await f.api("POST", "/api/houses/lab/secrets", { name: "gh", env: "GH_TOKEN", from: { source: "github-app", revision: listed.revision, account: INSTALLATION, version: listed.accounts[0]!.version } }))!;
    expect([staleSecret.status, JSON.stringify(staleSecret.body)]).toEqual([409, expect.stringContaining("changed since you looked")]);
    const replaced = (await f.api("DELETE", `/api/houses/lab/sources/github-app/accounts/${INSTALLATION}${chosen}`))!;
    expect([replaced.status, JSON.stringify(replaced.body)]).toEqual([409, expect.stringContaining("changed since you looked")]);
    const current = ((await ok("GET", "/api/houses/lab/sources")) as SourceSummary[])[0]!;
    const fresh = `?revision=${encodeURIComponent(current.revision)}&version=${encodeURIComponent(current.accounts[0]!.version)}`;
    await ok("DELETE", "/api/houses/lab?files=keep&accounts=keep");
    await householdConfig(f.paths.configFile).createHouse("lab");
    await f.reload();
    const remade = (await f.api("DELETE", `/api/houses/lab/sources/github-app/accounts/${INSTALLATION}${fresh}`))!;
    expect([remade.status, JSON.stringify(remade.body)]).toEqual([409, expect.stringContaining("was deleted or made again since this was asked")]);
    expect(rows("lab")).toBe(1);
    // Cleared for what follows: the account removed as listed now, the workspace as it is.
    const now = ((await ok("GET", "/api/houses/lab/sources")) as SourceSummary[])[0]!;
    await ok("DELETE", `/api/houses/lab/sources/github-app/accounts/${INSTALLATION}?revision=${encodeURIComponent(now.revision)}&version=${encodeURIComponent(now.accounts[0]!.version)}`);
    expect(rows("lab")).toBe(0);
    // A DELETE bound to the earlier one: refused; the new one stays.
    expect((await f.api("DELETE", `/api/houses/lab?files=keep&revision=${encodeURIComponent(opened)}`))!.status).toBe(409);
    expect((await ok("GET", "/api/houses")) as { name: string }[]).toEqual(expect.arrayContaining([expect.objectContaining({ name: "lab" })]));
    // Two DELETEs queued behind an add under way: the second, bound to the workspace as it came, is refused once the first deleted it.
    let release!: () => void;
    github.gate = new Promise<void>((resolve) => { release = resolve; });
    const dialed = github.dialed;
    const adding = add("lab").catch((error: Error) => error);
    await waitFor(() => github.dialed > dialed, 10_000);
    const first = f.api("DELETE", "/api/houses/lab?files=keep&accounts=keep");
    const second = f.api("DELETE", "/api/houses/lab?files=keep&accounts=keep");
    await pause(200);
    release();
    github.gate = undefined;
    await adding;
    expect((await first)!.status).toBe(200);
    const refused = (await second)!;
    expect([refused.status, JSON.stringify(refused.body)]).toEqual([409, expect.stringContaining("was deleted or made again since this was asked")]);
    // The add it waited for went in before the deletion, which kept it as an orphan (the owner's choice).
    expect(rows("lab")).toBe(1);
  } finally { await daemon.stop(); }
}, 60_000);

test("the daemon: a config that can't be read while an account is being added deletes nothing", async () => {
  const { f, daemon, ok, rows, add, form, github } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await add("lab");
    github.installations.set("2000003", { ...github.installations.get(INSTALLATION)!, login: "acme" });
    let release!: () => void;
    github.gate = new Promise<void>((resolve) => { release = resolve; });
    const dialed = github.dialed;
    const adding = add("lab", { ...form, installationId: "2000003" });
    await waitFor(() => github.dialed > dialed, 10_000);
    const good = readFileSync(f.paths.configFile, "utf8");
    writeFileSync(f.paths.configFile, `${good}\n  broken: [`);
    release();
    github.gate = undefined;
    await adding;
    await f.reload().catch(() => undefined);
    expect(rows("lab")).toBe(2);
    writeFileSync(f.paths.configFile, good);
    await f.reload();
    expect(rows("lab")).toBe(2);
  } finally { await daemon.stop(); }
}, 60_000);

test("the daemon: a secret that can't be saved never changes the installation it would come from; one that fails after the account went in says so, and how to add only the secret", async () => {
  const { f, daemon, ok, form, github, rev, version, change } = await appOn();
  const at = `/api/houses/${FIXTURE.house}`;
  const revision = await rev(FIXTURE.house);
  // More installations of the same App (its key the same), each added once.
  for (const id of ["2000003", "2000004"]) github.installations.set(id, { ...github.installations.get(INSTALLATION)! });
  const narrowing = async () => ((await ok("GET", `${at}/sources`)) as SourceSummary[])[0]!.accounts[0]!.fields;
  try {
    // An installation in use: a secret from it, its tokens narrowed to one repository.
    expect((await f.api("POST", `${at}/secrets`, { name: "gh", from: { source: "github-app", revision, fields: { ...form, repositories: "web" } }, env: "GH_TOKEN" }))!.status).toBe(201);
    const before = await narrowing();
    const mints = github.mints().length;
    // Again with the same name (the CLI's rerun), and with a header no source's value may go in (the admin's form):
    // refused before anything is sent to GitHub; the installation as it was.
    for (const body of [{ name: "gh", env: "GH2_TOKEN" }, { name: "jar", env: "JAR_TOKEN", header: "cookie" }]) {
      const answer = (await f.api("POST", `${at}/secrets`, { ...body, from: { source: "github-app", revision, fields: { ...form, repositories: "web, api" } } }))!;
      expect(answer.status).toBe(400);
      expect(JSON.stringify(answer.body)).not.toContain("was added, but");
    }
    expect(github.mints().length).toBe(mints);
    expect(await narrowing()).toEqual(before);
    // A secret of that name saved while the account is being added: the account is in, and the answer says so first.
    let release!: () => void;
    github.gate = new Promise<void>((resolve) => { release = resolve; });
    const dialed = github.dialed;
    const adding = f.api("POST", `${at}/secrets`, { name: "late", env: "LATE_TOKEN", from: { source: "github-app", revision, fields: { ...form, installationId: "2000003", repositories: "web, api" } } });
    await waitFor(() => github.dialed > dialed, 10_000);
    expect((await f.api("POST", `${at}/secrets`, { name: "late", value: "ghp_someone-elses-0123456789", hosts: ["api.github.com"], env: "OTHER_TOKEN" }))!.status).toBe(201);
    release();
    github.gate = undefined;
    const answer = (await adding)!;
    // Said first, with the account as data and a command that has everything the secret asked for.
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ error: expect.stringContaining(`GitHub App account 2000003 (acme (installation 2000003)) was added, but secret late was not saved: secret 'late' already exists. Add only the secret now, from that account: house secret add ${FIXTURE.house} <another name> --from github-app --account 2000003 --env LATE_TOKEN`), account: { account: "2000003", label: "acme (installation 2000003)", version: expect.any(String) } });
    // M19: the retry is bound to the account as committed (its version in the answer): one changed since is refused.
    const committed = (answer.body as { account: { version: string } }).account.version;
    expect(committed).toBe(await version(FIXTURE.house, "2000003"));
    await change(FIXTURE.house, { repositories: "docs" }, "2000003");
    const stale = (await f.api("POST", `${at}/secrets`, { name: "late2", env: "LATE_TOKEN", from: { source: "github-app", revision, account: "2000003", version: committed } }))!;
    expect([stale.status, JSON.stringify(stale.body)]).toEqual([409, expect.stringContaining("changed since you looked")]);
    // The retry the admin makes from it as it is now (another name): the secret alone, no form sent again (no lookup of
    // the installation, which an add makes; the secret's own token is minted at its reload).
    const lookups = () => github.received.filter((each) => new URL(each.url).pathname === "/app/installations/2000003").length;
    const lookupsNow = lookups();
    expect((await f.api("POST", `${at}/secrets`, { name: "late2", env: "LATE_TOKEN", from: { source: "github-app", revision, account: "2000003", version: await version(FIXTURE.house, "2000003") } }))!.status).toBe(201);
    expect(lookups()).toBe(lookupsNow);
    // M11: saved, then its apply refused: the saved secret's failure to apply, never "not saved" (nor a retry asked).
    const gateway = f.gateway as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> };
    const reconcile = gateway.reconcile.bind(f.gateway);
    gateway.reconcile = async () => { throw new Error("the gateway is not reachable"); };
    try {
      const unapplied = (await f.api("POST", `${at}/secrets`, { name: "late3", env: "LATE3_TOKEN", from: { source: "github-app", revision, fields: { ...form, installationId: "2000004", repositories: "web, api" } } }))!;
      expect([unapplied.status, JSON.stringify(unapplied.body)]).toEqual([500, expect.stringContaining("saved in household.yaml, but the daemon could not apply it")]);
      expect(JSON.stringify(unapplied.body)).not.toContain("was not saved");
    } finally { gateway.reconcile = reconcile; }
    expect(((await f.api("GET", `${at}/secrets`))!.body as SecretView[]).map((each) => each.name)).toContain("late3");
  } finally { await daemon.stop(); }
}, 60_000);

test("H18: a request as the bot through the daemon's real gateway: its GitHub App secret's placeholder filled with the installation's token (the rule's binding reaching the keeper), sent on to the upstream standing in for api.github.com", async () => {
  const github = new GitHubFake();
  const { pem } = appKey();
  github.installations.set(INSTALLATION, { appId: APP_ID, publicKey: createPublicKey(pem), login: "acme" });
  // api.github.com, stood in for by a local TLS server: its DNS answer public (never dialed), its requests sent here.
  const root = tempDir();
  const { files } = await ensureCertificates(join(root, "upstream"), ["api.github.com"]);
  const seen: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls: { cert: readFileSync(files.leafCert, "utf8"), key: readFileSync(files.leafKey, "utf8") },
    fetch: (request) => { seen.push(`${request.headers.get("host")} ${new URL(request.url).pathname} ${request.headers.get("authorization")}`); return Response.json({ ok: true }); },
  });
  const f = await householdFixture({ upstream: {
    resolve: async (host) => (host === "api.github.com" ? ["140.82.112.6"] : []),
    upstreamCa: readFileSync(files.caCert, "utf8"),
    upstreamAt: (target) => (target.host === "api.github.com" ? { address: "127.0.0.1", port: upstream.port! } : undefined),
  } });
  // The owner's allowlist names it (a name: public addresses only).
  await f.config.allowHost(FIXTURE.house, "api.github.com");
  const daemon = await f.start({ plugins: { bundled: [githubAppBundled()] }, outbound: github.outbound() });
  const at = `/api/houses/${FIXTURE.house}`;
  const file = (name: string) => (existsSync(join(f.paths.gatewaySecretsDir, name)) ? readFileSync(join(f.paths.gatewaySecretsDir, name), "utf8") : undefined);
  try {
    expect((await f.api("POST", "/api/plugins/github-app/enable", {}))!.status).toBe(200);
    await waitFor(() => f.lines.some((line) => line.includes(`plugin ${PLUGIN} (github-app 1.0.0) is on`)), 10_000);
    const [listed] = (await f.api("GET", `${at}/sources`))!.body as SourceSummary[];
    expect((await f.api("POST", `${at}/secrets`, { name: "gh", env: "GH_TOKEN", hosts: ["api.github.com"], from: { source: "github-app", revision: listed!.revision, fields: { appId: APP_ID, installationId: INSTALLATION, privateKey: pem } } }))!.status).toBe(201);
    await waitFor(() => file("secret.work.gh") === GitHubFake.token(github.minted), 10_000);
    const rule = f.gateway.policy.keys?.find((each) => each.house === FIXTURE.house && each.pet === FIXTURE.bot)?.credentials.find((each) => each.secret === "secret.work.gh");
    expect(rule?.binding).toEqual(expect.any(String));
    // As the bot's VM asks: through the gateway's proxy with its token, the placeholder in its header.
    const token = f.tokens.tokenFor({ house: FIXTURE.house, pet: FIXTURE.bot });
    const proxy = f.gateway.proxyUrl.replace("http://", `http://household:${token}@`);
    const ca = readFileSync(join(f.paths.tlsDir, "ca.crt"), "utf8");
    const answer = await fetch("https://api.github.com/repos/acme/web", { proxy, headers: { authorization: "Bearer household-secret-gh" }, tls: { ca }, keepalive: false });
    expect([answer.status, await answer.text()]).toEqual([200, JSON.stringify({ ok: true })]);
    expect(seen).toEqual([`api.github.com:443 /repos/acme/web Bearer ${file("secret.work.gh")}`]);
  } finally {
    await daemon.stop();
    await upstream.stop(true);
  }
}, 60_000);

test("M29: after a deletion that removed the installation but kept the workspace (409), the same installation is not added again (alone or with a secret) while a secret still names it; once that secret is removed, it is", async () => {
  const { f, daemon, ok, rev, add, form } = await appOn();
  const gateway = f.gateway as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> };
  const reconcile = gateway.reconcile.bind(f.gateway);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    expect((await f.api("POST", "/api/houses/lab/secrets", { name: "gh", env: "GH_TOKEN", from: { source: "github-app", revision: await rev("lab"), fields: { ...form, repositories: "web" } } }))!.status).toBe(201);
    const view = await ok("GET", "/api/houses/lab/source-accounts") as WorkspaceAccountsView;
    // Its removal's refresh held past the wait: removed, the workspace kept, its secret broken.
    gateway.reconcile = async (...args: unknown[]) => { await gate; return reconcile(...args); };
    const kept = (await f.api("DELETE", `/api/houses/lab?files=keep&accounts=remove&revision=${encodeURIComponent(view.revision)}&consent=${encodeURIComponent(view.consent)}`))!;
    expect(kept.status).toBe(409);
    expect((kept.body as { outcome: { removed: unknown[]; broken?: string[] } }).outcome).toMatchObject({ removed: [{ source: "github-app", account: INSTALLATION }], broken: ["gh"] });
    release();
    gateway.reconcile = reconcile;
    const words = `secret gh (account ${INSTALLATION}) of workspace lab still names GitHub App account it no longer has: remove that secret first (its name is free then, to add it again from an account the workspace has), then add the GitHub App account: nothing was added`;
    // The account alone, and with another secret (broader): refused, nothing added.
    const alone = (await f.api("POST", "/api/houses/lab/sources/github-app/accounts", { revision: await rev("lab"), fields: { ...form, repositories: "web, docs" } }))!;
    expect([alone.status, (alone.body as { error: string }).error]).toEqual([400, words]);
    const combined = (await f.api("POST", "/api/houses/lab/secrets", { name: "other", env: "OTHER_TOKEN", from: { source: "github-app", revision: await rev("lab"), fields: { ...form, repositories: "web, docs" } } }))!;
    expect([combined.status, (combined.body as { error: string }).error]).toEqual([400, words]);
    expect(((await ok("GET", "/api/houses/lab/sources")) as SourceSummary[])[0]!.accounts).toEqual([]);
    // Its secret removed: added again.
    expect((await f.api("DELETE", "/api/houses/lab/secrets/gh"))!.status).toBe(200);
    await add("lab", { ...form, repositories: "web, docs" });
    expect(((await ok("GET", "/api/houses/lab/sources")) as SourceSummary[])[0]!.accounts.map((each) => each.id)).toEqual([INSTALLATION]);
  } finally {
    release();
    gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 60_000);

test("M30: a deletion that removes no account, behind an add held in the workspace's turn with nothing queued, answers within a moment (202, queued) and goes through once the add settles", async () => {
  const { f, daemon, ok, add, rev, github } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    const revision = await rev("lab");
    let release!: () => void;
    github.gate = new Promise<void>((resolve) => { release = resolve; });
    const dialed = github.dialed;
    const adding = add("lab").catch((error: Error) => error);
    await waitFor(() => github.dialed > dialed, 10_000);
    const started = Date.now();
    const answer = (await f.api("DELETE", `/api/houses/lab?files=keep&accounts=keep&revision=${encodeURIComponent(revision)}`))!;
    expect([answer.status, answer.body]).toEqual([202, { queued: true }]);
    expect(Date.now() - started).toBeLessThan(15_000);
    release();
    github.gate = undefined;
    await adding;
    // Gone once the add it waited for settled (its account kept as an orphan: the owner's choice).
    const deadline = Date.now() + 10_000;
    let names: string[] = ["lab"];
    while (names.includes("lab") && Date.now() < deadline) {
      names = ((await ok("GET", "/api/houses")) as { name: string }[]).map((each) => each.name);
      if (names.includes("lab")) await pause(100);
    }
    expect(names).not.toContain("lab");
  } finally { await daemon.stop(); }
}, 60_000);

test("M28: an installation added with a secret whose name was taken meanwhile, its record not written: the refusal says what to do about the account, never to add only the secret", async () => {
  const { f, daemon, rev, form, github } = await appOn();
  const at = `/api/houses/${FIXTURE.house}`;
  // Every settled revision refused by the database itself (pending ones still written).
  const db = new Database(f.paths.database);
  for (const when of ["INSERT", "UPDATE"]) db.run(`CREATE TRIGGER no_settle_${when.toLowerCase()} BEFORE ${when} ON source_account_revisions WHEN NEW.revision NOT LIKE 'pending:%' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  db.close();
  try {
    let release!: () => void;
    github.gate = new Promise<void>((resolve) => { release = resolve; });
    const dialed = github.dialed;
    const adding = f.api("POST", `${at}/secrets`, { name: "late", env: "LATE_TOKEN", from: { source: "github-app", revision: await rev(FIXTURE.house), fields: form } });
    await waitFor(() => github.dialed > dialed, 10_000);
    expect((await f.api("POST", `${at}/secrets`, { name: "late", value: "ghp_someone-elses-0123456789", hosts: ["api.github.com"], env: "OTHER_TOKEN" }))!.status).toBe(201);
    release();
    github.gate = undefined;
    const answer = (await adding)!;
    expect(answer.status).toBe(409);
    const error = (answer.body as { error: string }).error;
    expect(error).toBe(`GitHub App account ${INSTALLATION} (acme (installation ${INSTALLATION})) was added, but secret late was not saved: secret 'late' already exists. Household could not record how the last change of account ${INSTALLATION} ended: its secrets get nothing until it does; turn its plugin off and on to settle it, or remove the account (and the secrets that use it) and add it again`);
  } finally { await daemon.stop(); }
}, 60_000);

/**
 * M29's race: a reload that read household.yaml (an old marker in it), held before its sources are prepared, while the
 * owner removes that secret and adds the installation again, broader. Its first publication once let go is checked
 * (never only after the queue drained): no rule of the old secret carries the new account's binding.
 */
async function staleReload(f: Awaited<ReturnType<typeof householdFixture>>, meanwhile: () => Promise<void>) {
  const config = f.config as unknown as { loadWithDigest: (...args: unknown[]) => Promise<unknown> };
  const load = config.loadWithDigest.bind(f.config);
  let reached = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  config.loadWithDigest = async (...args: unknown[]) => {
    const read = await load(...args);
    config.loadWithDigest = load;
    reached = true;
    await gate;
    return read;
  };
  const reloading = f.reload().catch(() => undefined);
  await waitFor(() => reached, 10_000);
  await meanwhile();
  // Its first publication, as the gateway is given it, and the secret's file at that moment.
  const gateway = f.gateway as unknown as { reconcile: (specs: unknown, keys: { pets: { house: string; pet: string; credentials: { secret: string; binding?: string }[] }[] }, access: unknown) => Promise<unknown> };
  const reconcile = gateway.reconcile.bind(f.gateway);
  let first: { rules: { secret: string; binding?: string }[]; file: boolean } | undefined;
  gateway.reconcile = async (specs, keys, access) => {
    if (!first) first = { rules: keys.pets.find((pet) => pet.house === FIXTURE.house && pet.pet === FIXTURE.bot)?.credentials.filter((rule) => rule.secret === "secret.work.gh") ?? [], file: existsSync(join(f.paths.gatewaySecretsDir, "secret.work.gh")) };
    return reconcile(specs, keys, access);
  };
  release();
  try {
    await waitFor(() => first !== undefined, 10_000);
  } finally {
    gateway.reconcile = reconcile;
    await reloading;
  }
  return first!;
}

test("M29 race: after a deletion that removed the installation (409), a reload that read the old secret, then the secret removed and the installation added again broader: its first publication binds nothing of the old secret", async () => {
  const { f, daemon, ok, rev, add, form } = await appOn();
  const at = `/api/houses/${FIXTURE.house}`;
  const gateway = f.gateway as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> };
  const reconcile = gateway.reconcile.bind(f.gateway);
  try {
    expect((await f.api("POST", `${at}/secrets`, { name: "gh", env: "GH_TOKEN", from: { source: "github-app", revision: await rev(FIXTURE.house), fields: { ...form, repositories: "web" } } }))!.status).toBe(201);
    const view = await ok("GET", `${at}/source-accounts`) as WorkspaceAccountsView;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    gateway.reconcile = async (...args: unknown[]) => { await held; return reconcile(...args); };
    const kept = (await f.api("DELETE", `${at}?files=keep&accounts=remove&revision=${encodeURIComponent(view.revision)}&consent=${encodeURIComponent(view.consent)}`))!;
    expect([kept.status, (kept.body as { outcome: { broken?: string[] } }).outcome.broken]).toEqual([409, ["gh"]]);
    release();
    gateway.reconcile = reconcile;
    await waitFor(() => !existsSync(join(f.paths.gatewaySecretsDir, "secret.work.gh")), 10_000);
    const first = await staleReload(f, async () => {
      expect((await f.api("DELETE", `${at}/secrets/gh`))!.status).toBe(200);
      await add(FIXTURE.house, { ...form, repositories: "web, docs" });
    });
    expect(first.rules.filter((rule) => rule.binding !== undefined)).toEqual([]);
    expect(first.file).toBe(false);
  } finally {
    gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 90_000);

test("M29 race: a reload that read a secret, then that secret removed, its installation removed and added again broader: its first publication binds nothing of the old secret", async () => {
  const { f, daemon, ok, rev, add, form, version } = await appOn();
  const at = `/api/houses/${FIXTURE.house}`;
  try {
    expect((await f.api("POST", `${at}/secrets`, { name: "gh", env: "GH_TOKEN", from: { source: "github-app", revision: await rev(FIXTURE.house), fields: { ...form, repositories: "web" } } }))!.status).toBe(201);
    await waitFor(() => existsSync(join(f.paths.gatewaySecretsDir, "secret.work.gh")), 10_000);
    const first = await staleReload(f, async () => {
      expect((await f.api("DELETE", `${at}/secrets/gh`))!.status).toBe(200);
      await ok("DELETE", `${at}/sources/github-app/accounts/${INSTALLATION}?revision=${encodeURIComponent(await rev(FIXTURE.house))}&version=${encodeURIComponent(await version(FIXTURE.house))}`);
      await add(FIXTURE.house, { ...form, repositories: "web, docs" });
    });
    expect(first.rules.filter((rule) => rule.binding !== undefined)).toEqual([]);
  } finally { await daemon.stop(); }
}, 90_000);
