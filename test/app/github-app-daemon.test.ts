import { expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("the daemon: a workspace deleted through Household has its App accounts and keys deleted (at once while the plugin is on, else when it is next on), and one made again under its name never sees them", async () => {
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
    // Deleted with it, in the same request.
    expect(rows("lab")).toBe(0);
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
    const deleted = after.findIndex((line) => line.includes("the accounts of deleted workspace den were deleted"));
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

test("the daemon: no config read deletes an account: a blank, missing or truncated household.yaml, and a slow reload that read it before a new workspace, leave every account; once restored, all are there", async () => {
  const { f, daemon, ok, rows, accounts, form } = await appOn();
  const gateway = f.gateway as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> };
  const reconcile = gateway.reconcile.bind(f.gateway);
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await ok("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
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
    await ok("POST", "/api/houses/fresh/sources/github-app/accounts", { fields: form });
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

test("the daemon: a workspace removed from household.yaml by hand keeps its accounts, listed as orphans (status, doctor, the admin's list), and deleted only when pruned", async () => {
  const { f, daemon, ok, rows, form } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await ok("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
    await householdConfig(f.paths.configFile).deleteHouse("lab");
    await f.reload();
    expect(rows("lab")).toBe(1);
    const status = await callControl<StatusReport>(f.paths.socket, "/status");
    expect(status!.orphanedSourceAccounts).toEqual([`workspace lab is no longer in the config, but ${PLUGIN} still has account ${INSTALLATION} of it (kept: removed by hand, not through Household): delete them with house secret source prune lab`]);
    expect(orphanedSourceFindings(status!)).toHaveLength(1);
    expect(await ok("GET", "/api/sources/orphans")).toEqual([{ source: "github-app", label: PLUGIN, house: "lab", accounts: [INSTALLATION] }]);
    // Made again by hand before it is pruned: the documented gap (it can't be told apart), so nothing is pruned for it.
    await householdConfig(f.paths.configFile).createHouse("lab");
    await f.reload();
    const refused = (await f.api("DELETE", "/api/sources/orphans/lab"))!;
    expect([refused.status, JSON.stringify(refused.body)]).toEqual([400, expect.stringContaining("workspace lab is in the config")]);
    expect(rows("lab")).toBe(1);
    // Removed again, then pruned: deleted.
    await householdConfig(f.paths.configFile).deleteHouse("lab");
    await f.reload();
    expect(await ok("DELETE", "/api/sources/orphans/lab")).toEqual({ pruned: 1 });
    expect(rows("lab")).toBe(0);
    expect(await ok("GET", "/api/sources/orphans")).toEqual([]);
  } finally { await daemon.stop(); }
}, 60_000);

test("the daemon: a workspace deleted through Household while an account is being added waits for the add, then deletes it with the rest; one made again under its name keeps its new accounts", async () => {
  const { f, daemon, ok, rows, accounts, form, github } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    let release!: () => void;
    github.gate = new Promise<void>((resolve) => { release = resolve; });
    const dialed = github.dialed;
    const adding = f.api("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
    await waitFor(() => github.dialed > dialed, 10_000);
    const deleting = f.api("DELETE", "/api/houses/lab?files=keep");
    await pause(200);
    release();
    github.gate = undefined;
    expect((await adding)!.status).toBe(201);
    expect((await deleting)!.status).toBe(200);
    expect(rows("lab")).toBe(0);
    // Made again: a new account stays, whatever the old work did.
    await ok("POST", "/api/houses", { name: "lab" });
    await ok("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
    await f.reload();
    expect(await accounts("lab")).toEqual([INSTALLATION]);
    // An add asked once the workspace is gone: nothing added.
    await ok("DELETE", "/api/houses/lab?files=keep");
    const late = (await f.api("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form }))!;
    expect(late.status).toBe(404);
    expect(rows("lab")).toBe(0);
  } finally { await daemon.stop(); }
}, 60_000);

test("the daemon: a config that can't be read while an account is being added deletes nothing", async () => {
  const { f, daemon, ok, rows, form, github } = await appOn();
  try {
    await ok("POST", "/api/houses", { name: "lab" });
    await ok("POST", "/api/houses/lab/sources/github-app/accounts", { fields: form });
    github.installations.set("2000003", { ...github.installations.get(INSTALLATION)!, login: "acme" });
    let release!: () => void;
    github.gate = new Promise<void>((resolve) => { release = resolve; });
    const dialed = github.dialed;
    const adding = f.api("POST", "/api/houses/lab/sources/github-app/accounts", { fields: { ...form, installationId: "2000003" } });
    await waitFor(() => github.dialed > dialed, 10_000);
    const good = readFileSync(f.paths.configFile, "utf8");
    writeFileSync(f.paths.configFile, `${good}\n  broken: [`);
    release();
    github.gate = undefined;
    expect((await adding)!.status).toBe(201);
    await f.reload().catch(() => undefined);
    expect(rows("lab")).toBe(2);
    writeFileSync(f.paths.configFile, good);
    await f.reload();
    expect(rows("lab")).toBe(2);
    expect(f.lines.some((line) => line.includes("deleted workspace lab"))).toBe(false);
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
    // Said first, with the account as data and a command that has everything the secret asked for.
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ error: expect.stringContaining(`GitHub App account ${INSTALLATION} (acme (installation ${INSTALLATION})) was added or changed, but secret late was not saved: secret 'late' already exists. Add only the secret now, from that account: house secret add ${FIXTURE.house} late --from github-app --account ${INSTALLATION} --env LATE_TOKEN`), account: { account: INSTALLATION, label: `acme (installation ${INSTALLATION})` } });
    // The retry the admin makes from it (another name): the secret alone, no new mint.
    const mintsNow = github.mints().length;
    expect((await f.api("POST", `${at}/secrets`, { name: "late2", env: "LATE_TOKEN", from: { source: "github-app", account: INSTALLATION } }))!.status).toBe(201);
    expect(github.mints().length).toBe(mintsNow);
  } finally { await daemon.stop(); }
}, 60_000);
