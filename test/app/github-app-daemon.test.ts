import { expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SecretView } from "../../src/app/web-views";
import type { SourceSummary } from "../../src/core/secret-sources";
import { scoutVmSecret } from "../../src/core/secrets";
import { keyParts } from "../../src/plugins/github-app/jwt.ts";
import { TABLE } from "../../src/plugins/github-app/store.ts";
import { Database } from "bun:sqlite";
import { waitFor } from "../helpers";
import { APP_ID, appKey, GitHubFake, githubAppBundled, INSTALLATION } from "../plugins/github-app-kit";
import { FIXTURE, householdFixture } from "./household-fixture";
import { householdConfig } from "../../src/app/kinds";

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
    expect((await call("POST", `${at}/sources/github-app/accounts`, { fields: { appId: APP_ID } })).status).toBe(400);
    sameLiteral();
    // On.
    expect((await call("POST", "/api/plugins/github-app/enable")).status).toBe(200);
    await waitFor(() => f.lines.some((line) => line.includes(`plugin ${PLUGIN} (github-app 1.0.0) is on`)), 10_000);
    sameLiteral();
    // An installation added by its form, then a secret from it.
    const added = await call("POST", `${at}/sources/github-app/accounts`, { flow: "form", fields: { appId: APP_ID, installationId: INSTALLATION, privateKey: pem, repositories: "web", permissions: "contents:read" } });
    expect([added.status, added.body]).toEqual([201, { account: INSTALLATION, label: `acme (installation ${INSTALLATION})` }]);
    const secret = await call("POST", `${at}/secrets`, { name: "gh", from: { source: "github-app", account: INSTALLATION }, env: "GH_TOKEN" });
    expect(secret.status).toBe(201);
    expect((secret.body as { secrets: SecretView[] }).secrets.find((each) => each.name === "gh")!.source).toEqual({ source: "github-app", label: PLUGIN, account: INSTALLATION, accountLabel: `acme (installation ${INSTALLATION})` });
    await waitFor(() => file("secret.work.gh") === GitHubFake.token(1), 10_000);
    // Filled by managed rules on GitHub's four hosts (the source's, as the secret took them), only where its placeholder stands.
    expect(rules().filter((rule) => rule.match === "household-secret-gh")).toEqual(["api.github.com", "github.com", "uploads.github.com", "codeload.github.com"].map((host) => ({ target: { host, port: 443 }, header: "authorization", prefix: "", secret: "secret.work.gh", strip: [], match: "household-secret-gh", managed: true })));
    sameLiteral();
    // Never a VM's: the bot's VM holds no key, token or marker; a scout's in-VM key is never this secret's value.
    const vm = JSON.stringify([...f.runtime.containers.values()]);
    for (const part of [...keyParts(pem), GitHubFake.token(1), "household-source:"]) expect(vm).not.toContain(part);
    const house = (await f.config.load()).houses.find((each) => each.name === FIXTURE.house)!;
    expect(scoutVmSecret(house.secrets ?? [], { secret: "gh", via: "vm", env: "GH_TOKEN", capability: "deploy" } as never)).toBeUndefined();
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
    await waitFor(() => file("secret.work.gh") === GitHubFake.token(2), 10_000);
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

test("the daemon: a removed workspace's App accounts and keys are deleted (at once while the plugin is on, else when it is next on), and a workspace made again under its name never sees them", async () => {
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
  const form = { appId: APP_ID, installationId: INSTALLATION, privateKey: pem };
  try {
    await ok("POST", "/api/plugins/github-app/enable");
    await waitFor(() => f.lines.some((line) => line.includes(`plugin ${PLUGIN} (github-app 1.0.0) is on`)), 10_000);
    // On: removed, its account deleted at once (its key with it); made again, it has none.
    await ok("POST", "/api/houses", { name: "lab" });
    await ok("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
    expect(rows("lab")).toBe(1);
    await ok("DELETE", "/api/houses/lab?files=keep");
    await waitFor(() => rows("lab") === 0, 10_000);
    await ok("POST", "/api/houses", { name: "lab" });
    expect(await accounts("lab")).toEqual([]);
    // Off: removed, kept to delete; made again meanwhile, it sees none of them; on again, they are deleted first.
    await ok("POST", "/api/houses", { name: "den" });
    await ok("POST", "/api/houses/den/sources/github-app/accounts", { fields: form });
    await ok("POST", "/api/plugins/github-app/disable");
    await ok("DELETE", "/api/houses/den?files=keep");
    await ok("POST", "/api/houses", { name: "den" });
    expect(rows("den")).toBe(1);
    const before = f.lines.length;
    await ok("POST", "/api/plugins/github-app/enable");
    await waitFor(() => rows("den") === 0, 10_000);
    // Deleted as it was turned on, before it counted as on (not left to the reload after).
    const after = f.lines.slice(before);
    const deleted = after.findIndex((line) => line.includes("the accounts of removed workspace den were deleted"));
    const on = after.findIndex((line) => line.includes(`plugin ${PLUGIN} (github-app 1.0.0) is on`));
    expect(deleted).toBeGreaterThanOrEqual(0);
    expect(on).toBeGreaterThan(deleted);
    expect(await accounts("den")).toEqual([]);
    // A secret naming the old account in the new workspace (written by hand) gets nothing.
    await f.config.addSecret("den", "gh", { hosts: ["api.github.com"], env: "GH_TOKEN" }, { from: { source: "github-app", account: INSTALLATION } });
    await f.reload();
    expect(existsSync(join(f.paths.gatewaySecretsDir, "secret.den.gh"))).toBe(false);
    const db = new Database(f.paths.database, { readonly: true });
    try { expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM source_houses").get()!.n).toBe(0); } finally { db.close(); }
    // Every account deleted: the key is in neither the database's file nor its log (secure_delete, then a checkpoint).
    for (const file of [f.paths.database, `${f.paths.database}-wal`]) {
      const bytes = existsSync(file) ? readFileSync(file).toString("latin1") : "";
      for (const part of keyParts(pem)) expect([file, bytes.includes(part)]).toEqual([file, false]);
    }
  } finally { await daemon.stop(); }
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
  await ok("POST", "/api/plugins/github-app/enable");
  await waitFor(() => f.lines.some((line) => line.includes(`plugin ${PLUGIN} (github-app 1.0.0) is on`)), 10_000);
  return { f, daemon, ok, rows, accounts, github, form: { appId: APP_ID, installationId: INSTALLATION, privateKey: pem } };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the daemon: an account added to a new workspace while a slow reload that read the config before it runs is kept: gone is never decided from that reload's snapshot", async () => {
  const { f, daemon, ok, rows, accounts, form } = await appOn();
  const gateway = f.gateway as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> };
  const reconcile = gateway.reconcile.bind(f.gateway);
  try {
    // The next reload stalls in the gateway's apply, after it has read the config.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let stalled = false;
    gateway.reconcile = async (...args: unknown[]) => { if (!stalled) { stalled = true; await gate; } return reconcile(...args); };
    const slow = f.reload();
    await waitFor(() => stalled, 10_000);
    await f.config.createHouse("fresh");
    await ok("POST", "/api/houses/fresh/sources/github-app/accounts", { fields: form });
    expect(rows("fresh")).toBe(1);
    release();
    await slow;
    await pause(300);
    expect(rows("fresh")).toBe(1);
    expect(await accounts("fresh")).toEqual([INSTALLATION]);
    expect(f.lines.some((line) => line.includes("removed workspace fresh"))).toBe(false);
  } finally {
    gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 60_000);

test("the daemon: a workspace removed and made again under its name before any reload sees none of the earlier one's accounts (marked as the config is written)", async () => {
  const { f, daemon, ok, rows, accounts, form } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await ok("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
    // Two writes of the config, no reload between them (the CLI's edit in the daemon's process, a script).
    await f.config.deleteHouse("lab");
    await f.config.createHouse("lab");
    expect(await accounts("lab")).toEqual([]);
    await waitFor(() => rows("lab") === 0, 10_000);
    await f.reload();
    expect(await accounts("lab")).toEqual([]);
  } finally { await daemon.stop(); }
}, 60_000);

test("the daemon: a workspace removed by a write outside its store (another process, a hand edit) is noted at the next reload, and its accounts deleted", async () => {
  const { f, daemon, ok, rows, form } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await ok("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
    await householdConfig(f.paths.configFile).deleteHouse("lab");
    expect(rows("lab")).toBe(1);
    await f.reload();
    await waitFor(() => rows("lab") === 0, 10_000);
  } finally { await daemon.stop(); }
}, 60_000);

test("the daemon, a known gap pinned: removed and made again under its name by a write outside its store with no reload between, the workspace keeps its accounts (docs/github-app.md says to remove them first)", async () => {
  const { f, daemon, ok, rows, accounts, form } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await ok("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
    const other = householdConfig(f.paths.configFile);
    await other.deleteHouse("lab");
    await other.createHouse("lab");
    await f.reload();
    await pause(300);
    // Today's behaviour, not a promise: Household can't tell this workspace from the one it was.
    expect(rows("lab")).toBe(1);
    expect(await accounts("lab")).toEqual([INSTALLATION]);
  } finally { await daemon.stop(); }
}, 60_000);

test("the daemon: an account whose workspace is removed while it is being added is never kept, and the add says so", async () => {
  const { f, daemon, ok, rows, form, github } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    // GitHub holds its answers: the account is being added when the workspace is removed.
    let release!: () => void;
    github.gate = new Promise<void>((resolve) => { release = resolve; });
    const dialed = github.dialed;
    const adding = f.api("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
    await waitFor(() => github.dialed > dialed, 10_000);
    await ok("DELETE", "/api/houses/lab?files=keep");
    release();
    github.gate = undefined;
    const answer = (await adding)!;
    expect([answer.status, JSON.stringify(answer.body)]).toEqual([400, expect.stringContaining("workspace lab was removed while the GitHub App account was being added: nothing was kept")]);
    await waitFor(() => rows("lab") === 0, 10_000);
    const db = new Database(f.paths.database, { readonly: true });
    try { expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM source_houses").get()!.n).toBe(0); } finally { db.close(); }
  } finally { await daemon.stop(); }
}, 60_000);

test("the daemon: a config that can't be read while an account is being added deletes nothing: the workspace's accounts stay, the new one with them once the config reads again", async () => {
  const { f, daemon, ok, rows, form, github } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await ok("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
    // A second installation of the same App.
    github.installations.set("2000003", { ...github.installations.get(INSTALLATION)!, login: "acme" });
    let release!: () => void;
    github.gate = new Promise<void>((resolve) => { release = resolve; });
    const dialed = github.dialed;
    const adding = f.api("POST", "/api/houses/lab/sources/github-app/accounts", { fields: { ...form, installationId: "2000003" } });
    await waitFor(() => github.dialed > dialed, 10_000);
    // The owner's half-saved edit: the config can't be read.
    const good = readFileSync(f.paths.configFile, "utf8");
    writeFileSync(f.paths.configFile, `${good}\n  broken: [`);
    release();
    github.gate = undefined;
    const answer = (await adding)!;
    expect([answer.status, JSON.stringify(answer.body)]).toEqual([400, expect.stringContaining("Household couldn't confirm that workspace lab is still in its config")]);
    expect(rows("lab")).toBe(2);
    // Fixed: checked again, and kept.
    writeFileSync(f.paths.configFile, good);
    await waitFor(() => f.lines.some((line) => line.includes("workspace lab is in the config: account 2000003 is kept")), 20_000);
    expect(rows("lab")).toBe(2);
    expect(f.lines.some((line) => line.includes("removed workspace lab"))).toBe(false);
  } finally { await daemon.stop(); }
}, 60_000);

test("the daemon: a secret that can't be saved never changes the installation it would come from; one that fails after the account went in says so, and how to add only the secret", async () => {
  const { f, daemon, ok, form, github } = await appOn();
  const at = `/api/houses/${FIXTURE.house}`;
  const narrowing = async () => ((await ok("GET", `${at}/sources`)) as SourceSummary[])[0]!.accounts[0]!.fields;
  try {
    // An installation in use: a secret from it, its tokens narrowed to one repository.
    expect((await f.api("POST", `${at}/secrets`, { name: "gh", from: { source: "github-app", fields: { ...form, repositories: "web" } }, env: "GH_TOKEN" }))!.status).toBe(201);
    const before = await narrowing();
    const mints = github.mints().length;
    // Again with the same name (the CLI's rerun), and with a header no source's value may go in (the admin's form):
    // refused before anything is sent to GitHub; the installation as it was.
    for (const body of [{ name: "gh", env: "GH2_TOKEN" }, { name: "jar", env: "JAR_TOKEN", header: "cookie" }]) {
      const answer = (await f.api("POST", `${at}/secrets`, { ...body, from: { source: "github-app", fields: { ...form, repositories: "web, api" } } }))!;
      expect(answer.status).toBe(400);
      expect(JSON.stringify(answer.body)).not.toContain("was added or changed");
    }
    expect(github.mints().length).toBe(mints);
    expect(await narrowing()).toEqual(before);
    // A secret of that name saved while the account is being added: the account is in, and the answer says so first.
    let release!: () => void;
    github.gate = new Promise<void>((resolve) => { release = resolve; });
    const dialed = github.dialed;
    const adding = f.api("POST", `${at}/secrets`, { name: "late", env: "LATE_TOKEN", from: { source: "github-app", fields: { ...form, repositories: "web, api" } } });
    await waitFor(() => github.dialed > dialed, 10_000);
    expect((await f.api("POST", `${at}/secrets`, { name: "late", value: "ghp_someone-elses-0123456789", hosts: ["api.github.com"], env: "OTHER_TOKEN" }))!.status).toBe(201);
    release();
    github.gate = undefined;
    const answer = (await adding)!;
    expect([answer.status, JSON.stringify(answer.body)]).toEqual([400, expect.stringContaining(`GitHub App account ${INSTALLATION} (acme (installation ${INSTALLATION})) was added or changed, but secret late was not saved: secret 'late' already exists. Add only the secret now, from that account: house secret add ${FIXTURE.house} late --from github-app --account ${INSTALLATION}`)]);
  } finally { await daemon.stop(); }
}, 60_000);
