import { afterEach, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { grantNamesOf, validateManifest } from "../../src/core/plugin-manifest";
import type { SourceSummary } from "../../src/core/secret-sources";
import { snapshotDatabase } from "../../src/infra/db-snapshot";
import { archivedPlugins, secretHolders } from "../../src/app/export";
import { bundledPlugins } from "../../src/app/plugins";
import manifest from "../../src/plugins/github-app/package.json" with { type: "json" };
import { JWT_BACKDATE_S, JWT_LIFETIME_S, keyParts, privateKeyProblem } from "../../src/plugins/github-app/jwt.ts";
import { migrations as accountMigrations, TABLE } from "../../src/plugins/github-app/store.ts";
import { githubAppSource } from "../../src/plugins/github-app/source.ts";
import { HouseholdError } from "../../src/core/errors";
import type { PluginContext } from "../../src/core/plugin";
import { tempDir } from "../helpers";
import { APP_ID, appKey, GitHubFake, githubKit, INSTALLATION, settle, type GitHubKit } from "./github-app-kit";

/*
 * The GitHub App plugin (p4-design.md §5.3): its manifest (off by default, its grants and hosts, its data holding
 * secrets), an installation added by its form (the key checked with node:crypto, a token minted as proof, narrowed as
 * the form says), the JWT it signs (RS256, iat 60 s back, 9 minutes), tokens kept for the secrets that name an account
 * (renewed at 50 minutes, `renewing` while under way; a failure said on the account, retried every 5 minutes, the old
 * token kept until it expires), and an account removed with its key. The key, every JWT and every token redacted, and
 * never in what the frame shows.
 */

/** As p4-design.md §5.3 decides them, not read from the plugin: renewed at 50 minutes, retried every 5. */
const RENEW_AFTER_MS = 50 * 60_000;
const RETRY_AFTER_MS = 5 * 60_000;

let kit: GitHubKit | undefined;
afterEach(async () => { await kit?.stop(); kit = undefined; });

/** The fields of the form for the kit's installation. */
const form = (pem: string, more: Record<string, unknown> = {}) => ({ appId: APP_ID, installationId: INSTALLATION, privateKey: pem, repositories: "acme/web, api", permissions: "contents:write, pull_requests:read", ...more });

/** A secret `name` of `house` from the kit's installation, saved as Household's own path saves it. */
async function secretFrom(k: GitHubKit, house: string, name: string, account = INSTALLATION, hosts = ["api.github.com", "github.com"]) {
  await k.config.addSecret(house, name, { hosts, env: `${name.toUpperCase()}_TOKEN` }, { from: { source: "github-app", account } });
}

test("its manifest: bundled, off by default, its grants, api.github.com its only outbound host, GitHub's four hosts its values go to, its data holding secrets", () => {
  const checked = validateManifest(manifest, { version: "0.24.0", reservedIds: new Set(), bundled: true });
  expect(checked.id).toBe("github-app");
  expect(manifest.household.defaultEnabled).toBe(false);
  expect(checked.grants).toEqual(["credential-source", "outbound", "storage"]);
  expect(grantNamesOf(checked).outbound).toEqual(["api.github.com"]);
  expect(checked.provides.credentialSources).toEqual([{ id: "github-app", hosts: ["api.github.com", "github.com", "uploads.github.com", "codeload.github.com"] }]);
  expect(checked.data).toEqual({ keeps: "its accounts' data (private keys included)", holdsSecrets: true });
});

test("a private key is checked with node:crypto, never quoted: an RSA key of 2048 bits or more, unencrypted, as GitHub's .pem", () => {
  const { pem } = appKey();
  expect(privateKeyProblem(pem)).toBeUndefined();
  // PKCS#8 as well, and CRLF line breaks.
  const pkcs8 = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  expect(privateKeyProblem(pkcs8.replace(/\n/g, "\r\n"))).toBeUndefined();
  const small = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const encrypted = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "a passphrase" }).toString();
  const damaged = pem.replace(/\n[A-Za-z0-9+/]{20}/, "\nAAAAAAAAAAAAAAAAAAAA");
  const cases: [unknown, string][] = [
    [small, "the private key is shorter than 2048 bits"],
    [ec, "the private key is not an RSA key, as a GitHub App's is"],
    [encrypted, "the private key is not the .pem file GitHub gave (-----BEGIN RSA PRIVATE KEY----- … -----END RSA PRIVATE KEY-----)"],
    [damaged, "the private key can't be read: it is damaged, or protected by a passphrase"],
    ["ghp_not-a-key", "the private key is not the .pem file GitHub gave (-----BEGIN RSA PRIVATE KEY----- … -----END RSA PRIVATE KEY-----)"],
    ["", "the private key is missing"],
  ];
  for (const [given, words] of cases) {
    expect(privateKeyProblem(given)).toBe(words);
    for (const part of typeof given === "string" && given ? keyParts(given) : []) expect(words).not.toContain(part);
  }
});

test("an installation added by its form: a token minted as proof with an RS256 JWT (iat 60 s back, 9 minutes, its App as issuer, signed by its key), narrowed to its repositories and permissions; kept with its key, which is never shown", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  const made = await kit.add("work", form(pem));
  expect(made).toEqual({ account: INSTALLATION, label: `acme (installation ${INSTALLATION})` });
  // The JWT: as GitHub reads it.
  const now = Math.floor(kit.clock.now() / 1000);
  expect(kit.github.jwts[0]).toEqual({ header: { alg: "RS256", typ: "JWT" }, payload: { iat: now - JWT_BACKDATE_S, exp: now + JWT_LIFETIME_S, iss: APP_ID }, verified: true });
  expect(JWT_BACKDATE_S).toBe(60);
  expect(JWT_LIFETIME_S).toBe(540);
  // Narrowed: only these repositories (by name) and these permissions.
  expect(kit.github.mints()).toEqual([{ installation: INSTALLATION, body: { repositories: ["web", "api"], permissions: { contents: "write", pull_requests: "read" } } }]);
  // Only to api.github.com, as GitHub's API asks to be called; the key itself in no request.
  expect(kit.github.received.map((each) => `${each.method} ${each.url}`)).toEqual([`GET https://api.github.com/app/installations/${INSTALLATION}`, `POST https://api.github.com/app/installations/${INSTALLATION}/access_tokens`]);
  for (const request of kit.github.received) for (const part of keyParts(pem)) expect(JSON.stringify(request)).not.toContain(part);
  // Kept in its own table; listed with its form's non-secret fields only.
  const db = new Database(kit.database, { readonly: true });
  try { expect(db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${TABLE} WHERE private_key LIKE '-----BEGIN RSA PRIVATE KEY-----%'`).get()!.n).toBe(1); } finally { db.close(); }
  const [summary] = kit.accounts.summariesNow("work", []) as SourceSummary[];
  expect(summary!.accounts).toEqual([{ id: INSTALLATION, account: `acme (installation ${INSTALLATION})`, fields: { appId: APP_ID, installationId: INSTALLATION, repositories: "web, api", permissions: "contents:write, pull_requests:read" }, secrets: [], version: expect.any(String) }]);
  expect(summary!.flows[0]!.fields.find((field) => field.key === "privateKey")).toMatchObject({ type: "string", secret: true, multiline: true });
  for (const part of [pem, ...keyParts(pem)]) expect(JSON.stringify(summary)).not.toContain(part);
  // Redacted wherever Household writes: the key whole, each of its lines, its body on one line, the JWT, the token.
  const jwt = kit.github.received[1]!.headers.authorization!.slice("Bearer ".length);
  const redact = (text: string) => kit!.host.redactMarked(text);
  expect(redact(`key: ${pem}`)).toBe("key: [redacted]");
  expect(redact(JSON.stringify({ key: pem }))).not.toContain(keyParts(pem)[3]!);
  expect(redact(`one line: ${keyParts(pem).at(-1)!}`)).toBe("one line: [redacted]");
  expect(redact(`jwt ${jwt}`)).toBe("jwt [redacted]");
  expect(redact(`token ${GitHubFake.token(1)}`)).toBe("token [redacted]");
  // Nothing of it in the lines Household wrote.
  for (const part of [...keyParts(pem), jwt, GitHubFake.token(1)]) expect(kit.lines.join("\n")).not.toContain(part);
});

test("a form GitHub refuses keeps nothing, and says why in GitHub's words without the key; a bad id, key or narrowing is refused before anything is sent", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  kit.github.refuse = { status: 422, message: "The permissions requested are not granted to this installation." };
  await expect(kit.add("work", form(pem))).rejects.toThrow(`GitHub refused a token for installation ${INSTALLATION}: HTTP 422 (The permissions requested are not granted to this installation.)`);
  expect(kit.accounts.summariesNow("work", [])[0]!.accounts).toEqual([]);
  kit.github.refuse = undefined;
  // Another App's key: GitHub can't verify the JWT.
  await expect(kit.add("work", form(appKey().pem))).rejects.toThrow(`GitHub refused installation ${INSTALLATION}: HTTP 401 (A JSON web token could not be decoded)`);
  // A repository of another owner than the installation's account: refused in words, before any token is asked for.
  const mintsBefore = kit.github.mints().length;
  await expect(kit.add("work", form(pem, { repositories: "acme/web, someone-else/api" }))).rejects.toThrow(`installation ${INSTALLATION} is on acme, not someone-else: its tokens reach only acme's repositories`);
  expect(kit.github.mints().length).toBe(mintsBefore);
  // The installation's own account, in any case: taken.
  expect((await kit.add("work", form(pem, { repositories: "ACME/web" }))).account).toBe(INSTALLATION);
  await kit.remove("work", INSTALLATION);
  const sent = kit.github.received.length;
  for (const [fields, words] of [
    [form(pem, { appId: "12a" }), "the App ID is a number GitHub shows (digits only)"],
    [form(pem, { installationId: "" }), "the installation ID is a number GitHub shows (digits only)"],
    [form("not a key"), "the private key is not the .pem file GitHub gave"],
    [form(pem, { repositories: "a/b/c" }), "a repository is named as on GitHub (name, or owner/name): a/b/c is not"],
    [form(pem, { permissions: "contents:everything" }), "a permission is name:read, name:write or name:admin: contents:everything is not"],
  ] as const) {
    const error = await kit.add("work", fields).then(() => new Error("added"), (caught: unknown) => caught as Error);
    expect(error.message).toContain(words);
    for (const part of keyParts(pem)) expect(error.message).not.toContain(part);
  }
  expect(kit.github.received.length).toBe(sent);
  expect(kit.accounts.summariesNow("work", [])[0]!.accounts).toEqual([]);
});

test("tokens for the secrets that name an account: published at once, renewed at 50 minutes, the old one in use while the new one is under way, each new one redacted", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  // The token minted as proof is the first value, until its own expiry: no second mint needed.
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(1));
  expect(kit.github.mints()).toHaveLength(1);
  expect(kit.marks.find((each) => each.value === GitHubFake.token(1))).toMatchObject({ expiresAt: kit.clock.now() + 60 * 60_000 });
  // Nothing before 50 minutes.
  await kit.clock.advance(RENEW_AFTER_MS - 1000);
  expect(kit.github.mints()).toHaveLength(1);
  // At 50 minutes a new one is asked for; while GitHub has not answered, the old one is what the gateway fills in.
  let release!: () => void;
  kit.github.gate = new Promise<void>((resolve) => { release = resolve; });
  await kit.clock.advance(1000);
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(1));
  expect(kit.outlook("secret.work.gh")).toEqual({});
  release();
  kit.github.gate = undefined;
  await settle();
  expect(kit.github.mints()).toHaveLength(2);
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(2));
  expect(kit.host.redactMarked(`now ${GitHubFake.token(2)}`)).toBe("now [redacted]");
  // The next at 50 minutes again.
  expect(kit.clock.pending()).toEqual([RENEW_AFTER_MS]);
});

test("renewing: with no token yet (Household started again), a request needing the value is held while the mint is under way, then the new one is filled in", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  // Turned off (its values withdrawn at once) and on again: its new run has no token in memory.
  await kit.host.disable("github-app");
  expect(kit.file("secret.work.gh")).toBeUndefined();
  await kit.host.reconcile({ "github-app": { enabled: true } });
  let release!: () => void;
  kit.github.gate = new Promise<void>((resolve) => { release = resolve; });
  await kit.apply();
  // The first keep mints, and tells the gateway it is renewing: a request is held for it, not refused.
  const outlook = kit.outlook("secret.work.gh", new AbortController().signal) as { none?: true; renewal?: Promise<void> };
  expect(outlook.none).toBe(true);
  expect(outlook.renewal).toBeInstanceOf(Promise);
  let over = false;
  void outlook.renewal!.then(() => { over = true; });
  await settle();
  expect(over).toBe(false);
  release();
  kit.github.gate = undefined;
  await settle();
  expect(over).toBe(true);
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(2));
  expect(kit.outlook("secret.work.gh")).toEqual({});
});

test("a failed renewal: said on the account, tried again every 5 minutes, the token it has kept until it expires; then a new one, the trouble gone", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(1));
  kit.github.refuse = { status: 500, message: "Server Error" };
  await kit.clock.advance(RENEW_AFTER_MS);
  expect(kit.github.mints()).toHaveLength(2);
  // Said on the account (the list and the secret's view), the old token still the gateway's.
  const trouble = `GitHub refused a token for installation ${INSTALLATION}: HTTP 500 (Server Error); trying again every 5 minutes, using the token it has until it expires`;
  expect(kit.accounts.summariesNow("work", [])[0]!.accounts[0]!.trouble).toBe(trouble);
  expect(kit.accounts.secretSource("work", `household-source:github-app:${INSTALLATION}`)).toMatchObject({ trouble });
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(1));
  expect(kit.values.values()).toEqual([GitHubFake.token(1)]);
  expect(kit.lines.some((line) => line.includes(`installation ${INSTALLATION} in workspace work: no new token`))).toBe(true);
  // Not again before 5 minutes; then again.
  await kit.clock.advance(RETRY_AFTER_MS - 1000);
  expect(kit.github.mints()).toHaveLength(2);
  await kit.clock.advance(1000);
  expect(kit.github.mints()).toHaveLength(3);
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(1));
  // GitHub answers again: the new token, the trouble gone.
  kit.github.refuse = undefined;
  await kit.clock.advance(RETRY_AFTER_MS);
  expect(kit.github.mints()).toHaveLength(4);
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(2));
  expect(kit.accounts.summariesNow("work", [])[0]!.accounts[0]!.trouble).toBeUndefined();
});

test("removing an account deletes its key at once: no row, no key in a backup made after, its token withdrawn from the gateway", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(1));
  await kit.remove("work", INSTALLATION);
  expect(kit.file("secret.work.gh")).toBeUndefined();
  expect(kit.values.values()).toEqual([]);
  const db = new Database(kit.database, { readonly: true });
  try { expect(db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${TABLE}`).get()!.n).toBe(0); } finally { db.close(); }
  // A backup's copy of the database (VACUUM INTO, as `house export` makes it) holds no trace of the key.
  const copy = join(tempDir(), "copy.db");
  snapshotDatabase(kit.database, copy);
  const bytes = readFileSync(copy).toString("latin1");
  for (const part of keyParts(pem)) expect(bytes).not.toContain(part);
  // Renewed no more.
  expect(kit.clock.pending()).toEqual([]);
});

test("its accounts are per workspace: one of another workspace is never minted for; an installation the workspace has is never replaced by its form: removed first, then added again", async () => {
  kit = await githubKit();
  const first = kit.installation();
  await kit.add("work", form(first.pem));
  expect(kit.accounts.summariesNow("play", [])[0]!.accounts).toEqual([]);
  // Added again in the same workspace (a new key, other repositories): refused, nothing sent to GitHub, nothing changed.
  const mints = kit.github.mints().length;
  await expect(kit.add("work", form(appKey().pem, { repositories: "docs", permissions: "" }))).rejects.toThrow(`installation ${INSTALLATION} is already connected in workspace work: to change it (its key, repositories or permissions), remove the secrets that use it and the installation, then add it again`);
  expect(kit.github.mints().length).toBe(mints);
  // Another narrowing, or a new key: removed, then added again.
  await kit.remove("work", INSTALLATION);
  const second = kit.installation();
  await kit.add("work", form(second.pem, { repositories: "docs", permissions: "" }));
  expect(kit.accounts.summariesNow("work", [])[0]!.accounts.map((each) => each.fields)).toEqual([{ appId: APP_ID, installationId: INSTALLATION, repositories: "docs", permissions: "" }]);
  expect(kit.github.mints().at(-1)!.body).toEqual({ repositories: ["docs"] });
  const db = new Database(kit.database, { readonly: true });
  try { expect(db.query<{ key: string }, []>(`SELECT private_key AS key FROM ${TABLE}`).all().map((row) => row.key)).toEqual([second.pem.trim()]); } finally { db.close(); }
});

test("a backup of a Household that used it lists it as holding secrets (its data is the private keys); one where it never ran does not", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  const copy = join(tempDir(), "copy.db");
  snapshotDatabase(kit.database, copy);
  expect(archivedPlugins(copy, bundledPlugins()).find((plugin) => plugin.id === "github-app")).toEqual({ id: "github-app", version: "1.0.0", source: "bundled", dataVersion: 2 });
  expect(secretHolders(archivedPlugins(copy, bundledPlugins()), bundledPlugins())).toEqual(["github-app"]);
  // Its key travels in the copy, as household.yaml's secrets travel in the archive.
  expect(readFileSync(copy).toString("latin1")).toContain(keyParts(pem)[2]!);
  await kit.stop();
  kit = await githubKit({ enabled: false });
  const unused = join(tempDir(), "unused.db");
  snapshotDatabase(kit.database, unused);
  expect(archivedPlugins(unused, bundledPlugins()).find((plugin) => plugin.id === "github-app")).toEqual({ id: "github-app", version: "1.0.0", source: "bundled", dataVersion: 0 });
  expect(secretHolders(archivedPlugins(unused, bundledPlugins()), bundledPlugins())).toEqual([]);
});

test("a broken account is not minted for at every reload: only its 5-minute retry asks GitHub again", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  kit.github.refuse = { status: 500, message: "Server Error" };
  // Failing at 50 and 55 minutes; at 59.5 the token it has is too close to its end to be handed out.
  await kit.clock.advance(RENEW_AFTER_MS + RETRY_AFTER_MS + 4.5 * 60_000);
  const after = kit.github.mints().length;
  expect(after).toBe(3);
  // Reloads meanwhile: no new mint for it (its retry at 60 minutes is the next).
  for (let n = 0; n < 3; n++) await kit.apply();
  expect(kit.github.mints().length).toBe(after);
  await kit.clock.advance(30_000);
  expect(kit.github.mints().length).toBe(after + 1);
});

test("a token close to its end is never handed out: a new one is minted first", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  // No secret names it until 30 seconds before its proof token runs out (no timer runs for it meanwhile).
  await kit.clock.advance(59.5 * 60_000);
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  expect(kit.github.mints()).toHaveLength(2);
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(2));
  expect(kit.marks.some((each) => each.slot.startsWith("source/") && each.value === GitHubFake.token(1))).toBe(false);
});

test("renewal is due 50 minutes after a token is minted, however late its first secret comes: added at minute 0, named at 15, renewed at 50", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  await kit.clock.advance(15 * 60_000);
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(1));
  expect(kit.clock.pending()).toEqual([35 * 60_000]);
  await kit.clock.advance(35 * 60_000);
  expect(kit.github.mints()).toHaveLength(2);
  expect(kit.file("secret.work.gh")).toBe(GitHubFake.token(2));
});

test("a token GitHub gives too short, or expired already, is a failed mint: refused at the form; at renewal said, retried every 5 minutes (never each second), the good token kept while it lasts", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  // At the form: refused, nothing kept.
  kit.github.lifetime = 30_000;
  await expect(kit.add("work", form(pem))).rejects.toThrow(`GitHub gave installation ${INSTALLATION} a token that runs out in 30 s`);
  kit.github.lifetime = -60_000;
  await expect(kit.add("work", form(pem))).rejects.toThrow(`GitHub gave installation ${INSTALLATION} a token that had expired already`);
  expect(kit.accounts.summariesNow("work", [])[0]!.accounts).toEqual([]);
  // A good one, then short ones at renewal while it is live.
  kit.github.lifetime = 60 * 60_000;
  await kit.add("work", form(pem));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  const good = kit.file("secret.work.gh");
  kit.github.lifetime = 30_000;
  const before = kit.github.mints().length;
  await kit.clock.advance(RENEW_AFTER_MS);
  expect(kit.github.mints().length).toBe(before + 1);
  expect(kit.file("secret.work.gh")).toBe(good);
  expect(kit.accounts.summariesNow("work", [])[0]!.accounts[0]!.trouble).toBe(`GitHub gave installation ${INSTALLATION} a token that runs out in 30 s; trying again every 5 minutes, using the token it has until it expires`);
  // A minute later: no mint (never one a second); then expired ones, at the 5-minute retry only.
  await kit.clock.advance(60_000);
  expect(kit.github.mints().length).toBe(before + 1);
  kit.github.lifetime = -60_000;
  await kit.clock.advance(4 * 60_000);
  expect(kit.github.mints().length).toBe(before + 2);
  expect(kit.file("secret.work.gh")).toBe(good);
  expect(kit.accounts.summariesNow("work", [])[0]!.accounts[0]!.trouble).toStartWith(`GitHub gave installation ${INSTALLATION} a token that had expired already`);
});

test("an account's trouble says the token it has is in use only while it has not run out", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  kit.github.refuse = { status: 500, message: "Server Error" };
  // Failing at 50 and 55 minutes; just before the token's end (60 minutes), then just after, with no answer from GitHub between.
  await kit.clock.advance(RENEW_AFTER_MS + RETRY_AFTER_MS + 4 * 60_000);
  const trouble = () => kit!.accounts.summariesNow("work", [])[0]!.accounts[0]!.trouble;
  expect(trouble()).toBe(`GitHub refused a token for installation ${INSTALLATION}: HTTP 500 (Server Error); trying again every 5 minutes, using the token it has until it expires`);
  kit.github.gate = new Promise<void>(() => {});
  await kit.clock.advance(60_000 + 1);
  expect(trouble()).toBe(`GitHub refused a token for installation ${INSTALLATION}: HTTP 500 (Server Error); trying again every 5 minutes`);
});

test("an account's key replaced (removed, added again with another): what is stored stays redacted, the key it replaced lapses an hour later; two forms for the same installation at once add one", async () => {
  kit = await githubKit({ hostClock: true });
  const first = kit.installation();
  await kit.add("work", form(first.pem));
  const second = kit.installation();
  await kit.remove("work", INSTALLATION);
  await kit.add("work", form(second.pem));
  await kit.clock.advance(2 * 60 * 60_000);
  const part = (pem: string) => keyParts(pem)[4]!;
  expect(kit.host.redactMarked(part(second.pem))).toBe("[redacted]");
  expect(kit.host.redactMarked(part(first.pem))).toBe(part(first.pem));
  // Two forms for the same new installation at once (the App has both keys): one at a time in the plugin; the first adds
  // it, the second is refused (already connected), its key never stored and let go.
  await kit.remove("work", INSTALLATION);
  const a = appKey(), b = appKey();
  kit.github.installations.set(INSTALLATION, { appId: APP_ID, publicKey: createPublicKey(a.pem), login: "acme", alsoKeys: [createPublicKey(b.pem)] });
  const source = kit.host.credentialSources().find((each) => each.id === "github-app")!;
  let release!: () => void;
  kit.github.gate = new Promise<void>((resolve) => { release = resolve; });
  const dialed = kit.github.dialed;
  const submit = (pem: string) => source.contribution!.flows.form!.submit!({ house: "work", fields: form(pem), signal: new AbortController().signal }).catch((error: Error) => error);
  const both = [submit(a.pem), submit(b.pem)];
  await settle();
  expect(kit.github.dialed - dialed).toBe(1);
  release();
  kit.github.gate = undefined;
  const [made, refused] = await Promise.all(both);
  expect(made).not.toBeInstanceOf(Error);
  expect((refused as Error).message).toContain("is already connected");
  const db = new Database(kit.database, { readonly: true });
  let stored: string;
  try { stored = db.query<{ key: string }, []>(`SELECT private_key AS key FROM ${TABLE}`).get()!.key; } finally { db.close(); }
  expect(stored).toBe(a.pem.trim());
  await kit.clock.advance(2 * 60 * 60_000);
  expect(kit.host.redactMarked(part(a.pem))).toBe("[redacted]");
  // A form GitHub refuses while another's key is stored: the stored one stays marked.
  await kit.remove("work", INSTALLATION);
  await kit.add("work", form(a.pem));
  await expect(kit.add("work", form(appKey().pem))).rejects.toThrow("is already connected");
  await kit.clock.advance(2 * 60 * 60_000);
  expect(kit.host.redactMarked(part(a.pem))).toBe("[redacted]");
});

test("v4.1 (3): its data's step 2 deletes the rows of the unreleased builds before Household kept its records: none is ever kept that Household doesn't know of", async () => {
  kit = await githubKit({ enabled: false });
  // As such a build left it: its table at step 1, an installation and its key in it.
  const raw = new Database(kit.database);
  raw.run("INSERT INTO owner_versions (owner, version) VALUES ('github-app', 1) ON CONFLICT (owner) DO UPDATE SET version = 1");
  raw.run(`CREATE TABLE ${TABLE} (workspace TEXT NOT NULL, id TEXT NOT NULL, app_id TEXT NOT NULL, installation_id TEXT NOT NULL, private_key TEXT NOT NULL, repositories TEXT NOT NULL, permissions TEXT NOT NULL, label TEXT NOT NULL, added TEXT NOT NULL, PRIMARY KEY (workspace, id))`);
  raw.run(`INSERT INTO ${TABLE} VALUES ('lab', '7', '1', '7', '-----BEGIN RSA PRIVATE KEY-----QA-ERA', '[]', '{}', 'qa', 'then')`);
  raw.close();
  await kit.host.reconcile({ "github-app": { enabled: true } });
  const db = new Database(kit.database, { readonly: true });
  try {
    expect(db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${TABLE}`).get()!.n).toBe(0);
    expect(db.query<{ version: number }, []>("SELECT version FROM owner_versions WHERE owner = 'github-app'").get()!.version).toBe(2);
  } finally { db.close(); }
  expect(kit.accounts.summariesNow("lab", [])[0]!.accounts).toEqual([]);
});

test("v4 (5): a form past Household's deadline keeps nothing: its signal is checked right before the installation is kept, so a late one never replaces an installation in use", async () => {
  // The plugin's own code over a stub `ctx`: its storage an in-memory table, GitHub a fetch that ignores the signal and
  // answers the mint only once Household's deadline has passed (the signal fired).
  const db = new Database(":memory:");
  for (const step of accountMigrations) db.run(step as string);
  const storage = {
    run: (sql: string, params: unknown[] = []) => ({ changes: db.run(sql, params as never[]).changes }),
    query: (sql: string) => { const statement = db.query(sql); return { get: (...params: unknown[]) => statement.get(...(params as never[])) as never, all: (...params: unknown[]) => statement.all(...(params as never[])) as never, run: (...params: unknown[]) => ({ changes: statement.run(...(params as never[])).changes }) }; },
    transaction: <T>(fn: () => T) => db.transaction(fn)(),
  };
  const controller = new AbortController();
  const ctx = {
    storage, signal: new AbortController().signal,
    lib: { userError: (message: string) => new HouseholdError(message) },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    secrets: { mark: () => {}, release: () => {} },
    timers: { timeout: () => () => {} },
    net: { fetch: async (url: string, init: { method: string }) => {
      if (init.method === "GET") return new Response(JSON.stringify({ account: { login: "acme" } }), { status: 200 });
      controller.abort();
      return new Response(JSON.stringify({ token: "ghs_late-token-0123456789", expires_at: new Date(Date.now() + 3_600_000).toISOString() }), { status: 201 });
    } },
  } as unknown as PluginContext;
  const source = githubAppSource(ctx, { now: () => Date.now(), timeout: () => () => {} });
  const { pem } = appKey();
  await expect(source.flows.form!.submit!({ house: "work", fields: form(pem), signal: controller.signal })).rejects.toThrow(`installation ${INSTALLATION} was not added: Household stopped waiting for it`);
  expect(source.accounts("work")).toEqual([]);
  // Without the deadline passed: kept.
  const fresh = new AbortController();
  const ok = githubAppSource({ ...ctx, net: { fetch: async (url: string, init: { method: string }) => (init.method === "GET" ? new Response(JSON.stringify({ account: { login: "acme" } }), { status: 200 }) : new Response(JSON.stringify({ token: "ghs_token-0123456789", expires_at: new Date(Date.now() + 3_600_000).toISOString() }), { status: 201 })) } } as unknown as PluginContext, { now: () => Date.now(), timeout: () => () => {} });
  expect((await ok.flows.form!.submit!({ house: "work", fields: form(pem), signal: fresh.signal })).connection).toBe(INSTALLATION);
  db.close();
});

test("v4.1 (4), m7: every write of its accounts is made within Household's call, before it resolves: each one recorded as SQLite makes it, none after a call (renewals, reloads, timers), an add and a removal each within its call", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  // Every change of its table, as SQLite makes it: the test's own triggers, into a table named as the plugin's (so its guard lets them run), in order.
  const raw = new Database(kit.database);
  raw.run("CREATE TABLE p_github_app__test_mutations (seq INTEGER PRIMARY KEY, what TEXT NOT NULL)");
  for (const [event, row] of [["INSERT", "NEW"], ["UPDATE", "NEW"], ["DELETE", "OLD"]] as const) raw.run(`CREATE TRIGGER test_${event.toLowerCase()} AFTER ${event} ON ${TABLE} BEGIN INSERT INTO p_github_app__test_mutations (what) VALUES ('${event.toLowerCase()} ' || ${row}.workspace || '/' || ${row}.id); END`);
  const log = () => raw.query<{ what: string }, []>("SELECT what FROM p_github_app__test_mutations ORDER BY seq").all().map((row) => row.what);
  /** What `step` wrote, and nothing after it resolved while the clock and the frame went on (a renewal, a reload, timers). */
  const during = async (step: () => Promise<unknown>) => {
    const before = log().length;
    await step();
    const made = log().slice(before);
    await kit!.apply();
    await kit!.clock.advance(RENEW_AFTER_MS + 1000);
    await settle();
    await kit!.clock.advance(RETRY_AFTER_MS * 2);
    await settle();
    expect(log().slice(before)).toEqual(made);
    return made;
  };
  try {
    expect(await during(() => kit!.add("work", form(pem)))).toEqual([`insert work/${INSTALLATION}`]);
    await secretFrom(kit, "work", "gh");
    // Renewals of its token, its secret applied: no write.
    expect(await during(async () => undefined)).toEqual([]);
    await kit.config.removeSecret("work", "gh");
    expect(await during(() => kit!.remove("work", INSTALLATION, []))).toEqual([`delete work/${INSTALLATION}`]);
  } finally { raw.close(); }
});

test("H17: a reload held between prepare and commit around an add, and around a removal and an add again with another narrowing: the earlier token, its file still there, is never served", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await secretFrom(kit, "work", "gh");
  // Prepared before the account exists (the secret names none yet), committed after it was added: nothing served from
  // that rule until a binding for the settled account is in force.
  const before = await kit.prepare();
  await kit.add("work", form(pem));
  await before.commit();
  expect(kit.outlook("secret.work.gh")).not.toEqual({});
  await kit.apply();
  const broad = kit.file("secret.work.gh")!;
  expect(kit.outlook("secret.work.gh")).toEqual({});
  // Prepared with the broader account, which is then removed and added again narrower, committed after: its file still
  // the broader token, never served (the rule's binding is the earlier incarnation's).
  const held = await kit.prepare();
  await kit.config.removeSecret("work", "gh");
  await kit.remove("work", INSTALLATION);
  await kit.add("work", form(pem, { repositories: "web" }));
  await secretFrom(kit, "work", "gh");
  writeFileSync(join(kit.directory, "secret.work.gh"), broad);
  await held.commit();
  expect(kit.outlook("secret.work.gh")).not.toEqual({});
  // Applied again: the narrower token, served.
  await kit.apply();
  expect(kit.file("secret.work.gh")).not.toBe(broad);
  expect(kit.outlook("secret.work.gh")).toEqual({});
});

test("M18: an account's gateway binding is its own: a sibling added, changed or removed never cuts its secret off, though no new token comes meanwhile", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  // A second installation of the same App (its key the same).
  kit.github.installations.set("2000003", { ...kit.github.installations.get(INSTALLATION)! });
  await kit.add("work", form(pem, { installationId: "2000003" }));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  const token = kit.file("secret.work.gh")!;
  // GitHub answers nothing from now on: no token is minted again for the secret.
  kit.github.gate = new Promise<void>(() => {});
  await kit.remove("work", "2000003");
  await kit.apply();
  expect(kit.file("secret.work.gh")).toBe(token);
  expect(kit.outlook("secret.work.gh")).toEqual({});
  kit.github.gate = undefined;
});

test("H16: an installation's repositories at the form's limit are shown back whole, within it (never dropped from its view)", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  const names = Array.from({ length: 420 }, (_, n) => `repo${String(n).padStart(4, "0")}`);
  const typed = names.join(",");
  expect(typed.length).toBeLessThanOrEqual(4000);
  await kit.add("work", form(pem, { repositories: typed, permissions: "contents:write" }));
  const [shown] = kit.accounts.summariesNow("work", [])[0]!.accounts;
  expect((shown!.fields!.repositories as string).split(/[ ,]+/)).toEqual(names);
  expect((shown!.fields!.repositories as string).length).toBeLessThanOrEqual(4000);
});

test("M21: an installation added, or added again, whose settlement can't be written: its secret's live rule refuses at once, and stays cut until it is settled", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  const store = kit.store.sourceHouses;
  const bump = store.bumpAccount.bind(store);
  let failing: "all" | "settled" | undefined = "all";
  store.bumpAccount = (owner, source, house, account, pending) => { if (failing === "all" || (failing === "settled" && !pending)) throw new Error("disk full"); return bump(owner, source, house, account, pending); };
  // A failed first add (no record of it written at all: never the store's first revision taken as settled): the account
  // kept, the owner told, nothing served.
  expect((await kit.add("work", form(pem))).warning).toBe(`Household holds no record of account ${INSTALLATION} (how its add ended was never recorded): its secrets get nothing; remove the account (and the secrets that use it) and add it again`);
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  expect(kit.outlook("secret.work.gh")).not.toEqual({});
  // Settled (removed and added again): served.
  failing = undefined;
  await kit.config.removeSecret("work", "gh");
  await kit.remove("work", INSTALLATION);
  await kit.add("work", form(pem));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  expect(kit.outlook("secret.work.gh")).toEqual({});
  // A failed re-add: never the first incarnation's settled revision; the live rule refuses at once (no reload).
  failing = "settled";
  await kit.config.removeSecret("work", "gh");
  await kit.remove("work", INSTALLATION);
  await kit.add("work", form(pem));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  expect(kit.outlook("secret.work.gh")).not.toEqual({});
  store.bumpAccount = bump;
});

test("M18: a sibling removed while an account's renewal can't be written: its earlier token, still valid, stays in use (the epoch is the account's own)", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  kit.github.installations.set("2000003", { ...kit.github.installations.get(INSTALLATION)! });
  await kit.add("work", form(pem, { installationId: "2000003" }));
  await secretFrom(kit, "work", "gh");
  await kit.apply();
  const first = kit.file("secret.work.gh")!;
  const blocker = join(kit.directory, ".secret.work.gh.tmp");
  mkdirSync(blocker, { recursive: true });
  try {
    // Its renewal at 50 minutes: minted, but its file can't be written; the earlier one, still valid, is used.
    await kit.clock.advance(RENEW_AFTER_MS + 1000);
    await settle();
    expect(kit.file("secret.work.gh")).toBe(first);
    expect(kit.outlook("secret.work.gh")).toEqual({});
    // The sibling removed: still so.
    await kit.remove("work", "2000003");
    expect(kit.outlook("secret.work.gh")).toEqual({});
  } finally { rmSync(blocker, { recursive: true, force: true }); }
});

test("Mc/M26: marks an ended activation or a crash left are settled as the plugin's whole list says when it comes on again (turned off and on, and after a restart): one installed served again, one gone cleared", async () => {
  kit = await githubKit();
  const { pem } = kit.installation();
  await kit.add("work", form(pem));
  const provider = { plugin: "github-app", id: "github-app" };
  const marks = (k: GitHubKit) => {
    k.store.sourceHouses.bumpAccount("github-app", "github-app", "work", INSTALLATION, true);
    k.store.sourceHouses.bumpAccount("github-app", "github-app", "work", "2000009", true);
    expect(k.store.sourceHouses.pendingAccounts()).toHaveLength(2);
    expect(() => k.accounts.binding(provider, "work", "gh", INSTALLATION)).toThrow();
  };
  const settledNow = (k: GitHubKit) => {
    expect(k.store.sourceHouses.pendingAccounts()).toEqual([]);
    expect(k.accounts.binding(provider, "work", "gh", INSTALLATION)).toEqual(expect.any(String));
    expect(k.store.sourceHouses.accountRevision("github-app", "github-app", "work", "2000009")).toBe("0");
    expect(k.accounts.unsettledLines()).toEqual([]);
  };
  // Turned off and on.
  marks(kit);
  await kit.host.reconcile({ "github-app": { enabled: false } });
  expect(kit.store.sourceHouses.pendingAccounts()).toHaveLength(2);
  await kit.host.finishing("github-app"); // its finish runs outside the reload (p6-design.md §4.7): on again after it
  await kit.host.reconcile({ "github-app": { enabled: true } });
  settledNow(kit);
  // Household stopped with them left, then started again.
  marks(kit);
  const database = kit.database;
  await kit.stop();
  kit = await githubKit({ database });
  settledNow(kit);
});
