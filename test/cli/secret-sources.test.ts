import { afterEach, expect, spyOn, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addSecretFrom, runSecretSources, type FormIo } from "../../src/cli/sources";
import { runMore } from "../../src/cli/commands";
import { blockReader } from "../../src/cli/terminal";
import { keyParts } from "../../src/plugins/github-app/jwt.ts";
import { tempDir, waitFor } from "../helpers";
import { APP_ID, appKey, GitHubFake, githubAppBundled, INSTALLATION } from "../plugins/github-app-kit";
import { FIXTURE, householdFixture } from "../app/household-fixture";

/*
 * `house secret add … --from <source>` and `house secret source ls|rm` (G2): the daemon's routes, as the admin calls
 * them, here against a real daemon with the GitHub App plugin and GitHub a fake. A form's plain fields by --set, its
 * secret one (the private key) never: asked hidden or piped in; nothing the CLI prints carries the key.
 */

const stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

/** What a terminal (or a pipe) gives the form: the key for its secret field, nothing asked unless `interactive`. */
const piped = (pem: string, interactive = false, asked: string[] = []): FormIo => ({ secret: async () => pem, interactive, ask: async (question) => { asked.push(question); return ""; } });

async function running() {
  const github = new GitHubFake();
  const { pem } = appKey();
  github.installations.set(INSTALLATION, { appId: APP_ID, publicKey: createPublicKey(pem), login: "acme" });
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [githubAppBundled()] }, outbound: github.outbound() });
  stops.push(() => daemon.stop());
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  stops.push(async () => log.mockRestore());
  return { f, github, pem, said };
}

test("house secret add --from: refused while its plugin is off (and how to turn it on); a secret field never from the command line; the form's fields by --set, the key piped in; then a second secret by --account", async () => {
  const { f, pem, said, github } = await running();
  const add = (name: string, values: Parameters<typeof addSecretFrom>[3], io: FormIo = piped(pem)) => addSecretFrom(f.paths, FIXTURE.house, name, values, io);
  await expect(add("gh", { from: "github-app", env: "GH_TOKEN" })).rejects.toThrow("GitHub App can't be used now: not available: needs plugin GitHub App (off); its accounts' data (private keys included) is kept (house plugin enable github-app)");
  expect((await f.api("POST", "/api/plugins/github-app/enable", {}))!.status).toBe(200);
  await waitFor(() => f.lines.some((line) => line.includes("plugin GitHub App (github-app 1.0.0) is on")), 10_000);
  // The key on the command line: refused, and the refusal does not quote it.
  const onLine = await add("gh", { from: "github-app", env: "GH_TOKEN", set: [`appId=${APP_ID}`, `privateKey=${pem}`] }).then(() => new Error("added"), (error: unknown) => error as Error);
  expect(onLine.message).toBe("Private key is a secret: it never goes on the command line, where the shell's history and the process list keep it: leave it out, and paste it when asked (hidden) or pipe it in");
  await expect(add("gh", { from: "github-app", env: "GH_TOKEN", value: "x" })).rejects.toThrow("a secret from a credential source takes no --value: its source gives it");
  await expect(add("gh", { from: "github-app" })).rejects.toThrow("say the variable bots find its placeholder in: --env VAR");
  // Piped in, with no --set: the plain fields can't be asked.
  await expect(add("gh", { from: "github-app", env: "GH_TOKEN" })).rejects.toThrow("give GitHub App's form's fields with --set: appId, installationId, repositories, permissions");
  await expect(add("gh", { from: "github-app", env: "GH_TOKEN", set: ["nothing=1"] })).rejects.toThrow("the form has no field nothing: its fields are appId, installationId, privateKey, repositories, permissions");
  // Its fields by --set, the key piped in: the account, then the secret from it.
  const lines = await add("gh", { from: "github-app", env: "GH_TOKEN", set: [`appId=${APP_ID}`, `installationId=${INSTALLATION}`, "repositories=web", "permissions=contents:read"] });
  expect(lines).toEqual([
    `GitHub App account ${INSTALLATION} (acme (installation ${INSTALLATION})) added to workspace '${FIXTURE.house}'`,
    `secret '${FIXTURE.house}/gh' added: its value from GitHub App account ${INSTALLATION}; bots get a placeholder in GH_TOKEN from their next VM`,
  ]);
  // Run again with the same name and other repositories: refused before the installation is touched (no request to
  // GitHub), in the daemon's words.
  const mints = github.mints().length;
  await expect(add("gh", { from: "github-app", env: "GH_TOKEN", set: [`appId=${APP_ID}`, `installationId=${INSTALLATION}`, "repositories=web,api"] })).rejects.toThrow("secret 'gh' already exists");
  expect(github.mints().length).toBe(mints);
  // The same installation added again, by another secret's form: refused (never changed in place: removed first, then added again).
  await expect(add("gh9", { from: "github-app", env: "GH9_TOKEN", set: [`appId=${APP_ID}`, `installationId=${INSTALLATION}`, "repositories=web"] })).rejects.toThrow(`installation ${INSTALLATION} is already connected in workspace ${FIXTURE.house}: to change it (its key, repositories or permissions), remove the secrets that use it and the installation, then add it again`);
  // At a terminal, what --set leaves out is asked (the key hidden, by its own reader): another installation of the App.
  github.installations.set("2000003", { ...github.installations.get(INSTALLATION)! });
  const asked: string[] = [];
  await add("gh2", { from: "github-app", env: "GH2_TOKEN", set: [`appId=${APP_ID}`, "installationId=2000003"] }, piped(pem, true, asked));
  expect(asked).toEqual(["Repositories (Names, comma-separated (owner/ optional): tokens reach only these. Empty: every repository the installation has.): ", "Permissions (name:read or name:write, comma-separated (contents:write, pull_requests:write): tokens get only these. Empty: all the installation was granted.): "]);
  // A second secret from the same account, by --account: no form, no key asked.
  const noKey: FormIo = { secret: async () => { throw new Error("asked for the key"); }, interactive: false, ask: async () => "" };
  expect(await add("gh3", { from: "github-app", account: INSTALLATION, env: "GH3_TOKEN", hosts: "api.github.com" }, noKey)).toEqual([`secret '${FIXTURE.house}/gh3' added: its value from GitHub App account ${INSTALLATION}; bots get a placeholder in GH3_TOKEN from their next VM`]);
  // Hidden from bots from the start (--hide-from-bots), written with it; --scouts refused before anything is asked.
  expect(await add("gh6", { from: "github-app", account: INSTALLATION, env: "GH6_TOKEN", hosts: "api.github.com", hidden: true }, noKey)).toEqual([`secret '${FIXTURE.house}/gh6' added: its value from GitHub App account ${INSTALLATION}; hidden from bots and sideworkers`]);
  expect((await f.config.load()).houses.find((house) => house.name === FIXTURE.house)!.secrets!.find((secret) => secret.name === "gh6")!.onlyForCapabilities).toEqual([]);
  expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/secrets/gh6`))!.status).toBe(200);
  await expect(add("gh7", { from: "github-app", account: INSTALLATION, env: "GH7_TOKEN", scouts: true }, noKey)).rejects.toThrow("a secret from a credential source never reaches a scout: leave out --scouts");
  // The same through the command itself: its flags reach the request (hidden), or refuse it (--scouts).
  const cli = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "src", "cli", "main.ts"), ...args], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: dirname(f.paths.configFile), HOUSEHOLD_STATE_DIR: f.paths.stateDir }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { code: await proc.exited, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() };
  };
  const hidden = await cli("secret", "add", FIXTURE.house, "gh8", "--from", "github-app", "--account", INSTALLATION, "--env", "GH8_TOKEN", "--hosts", "api.github.com", "--hide-from-bots");
  expect([hidden.code, hidden.out]).toEqual([0, `secret '${FIXTURE.house}/gh8' added: its value from GitHub App account ${INSTALLATION}; hidden from bots and sideworkers\n`]);
  expect((await f.config.load()).houses.find((house) => house.name === FIXTURE.house)!.secrets!.find((secret) => secret.name === "gh8")!.onlyForCapabilities).toEqual([]);
  expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/secrets/gh8`))!.status).toBe(200);
  const scouts = await cli("secret", "add", FIXTURE.house, "gh9", "--from", "github-app", "--account", INSTALLATION, "--env", "GH9_TOKEN", "--scouts");
  expect([scouts.code, scouts.err]).toEqual([2, expect.stringContaining("a secret from a credential source never reaches a scout: leave out --scouts")]);
  // A host GitHub App never fills: added, and said.
  expect(await add("gh5", { from: "github-app", account: INSTALLATION, env: "GH5_TOKEN", hosts: "api.github.com,raw.githubusercontent.com" }, noKey)).toEqual([
    `secret '${FIXTURE.house}/gh5' added: its value from GitHub App account ${INSTALLATION}; bots get a placeholder in GH5_TOKEN from their next VM`,
    "warning: GitHub App gives values only for api.github.com, github.com, uploads.github.com, codeload.github.com: requests to raw.githubusercontent.com that carry this secret are refused, never filled",
  ]);
  expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/secrets/gh5`))!.status).toBe(200);
  await expect(add("gh4", { from: "github-app", account: "9999", env: "GH4_TOKEN" }, noKey)).rejects.toThrow(`no GitHub App account 9999 in workspace '${FIXTURE.house}': add it first (its form), then the secret`);
  // Listed, then removed only once no secret uses it.
  await runSecretSources(f.paths, ["ls", FIXTURE.house]);
  expect(said).toEqual([
    `GitHub App (github-app)  add: house secret add ${FIXTURE.house} <name> --from github-app --env VAR`,
    `  ${INSTALLATION}  acme (installation ${INSTALLATION})  secrets: gh, gh3`,
    "  2000003  acme (installation 2000003)  secrets: gh2",
  ]);
  await expect(runSecretSources(f.paths, ["rm", FIXTURE.house, "github-app", INSTALLATION])).rejects.toThrow(`GitHub App account ${INSTALLATION} is used by secrets gh, gh3: remove them first`);
  for (const name of ["gh", "gh3"]) expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/secrets/${name}`))!.status).toBe(200);
  await runSecretSources(f.paths, ["rm", FIXTURE.house, "github-app", INSTALLATION]);
  expect(said.at(-1)).toBe(`account ${INSTALLATION} of github-app removed from workspace '${FIXTURE.house}': what it kept for it is deleted`);
  // m8: its plugin off, a removal says so (the account kept), never "no such account".
  expect((await f.api("POST", "/api/plugins/github-app/disable", {}))!.status).toBe(200);
  await expect(runSecretSources(f.paths, ["rm", FIXTURE.house, "github-app", "2000003"])).rejects.toThrow("GitHub App can't be used now: not available: needs plugin GitHub App (off); its accounts' data (private keys included) is kept (house plugin enable github-app)");
  // A name with no orphaned accounts (none, or a workspace the config has): nothing pruned, said.
  for (const name of ["gone-by-hand", FIXTURE.house]) {
    await runSecretSources(f.paths, ["prune", name]);
    expect(said.at(-1)).toBe(`no credential source accounts of a workspace '${name}' that is not in the config`);
  }
  // Nothing the CLI said or was answered carries the key.
  for (const part of keyParts(pem)) {
    expect([...said, ...lines].join("\n")).not.toContain(part);
    expect(f.lines.join("\n")).not.toContain(part);
  }
}, 60_000);

test("a hidden block: a key pasted whole ends at its END line (CRLF or not), at an empty line, or at Ctrl-D; Ctrl-C quits", () => {
  const { pem } = appKey();
  const read = (chunks: string[]) => {
    const reader = blockReader();
    let state: string = "more";
    for (const chunk of chunks) { state = reader.feed(chunk); if (state !== "more") break; }
    return { state, text: reader.text() };
  };
  expect(read([`\x1b[200~${pem}\x1b[201~`, "\r"])).toEqual({ state: "done", text: pem.trim() });
  expect(read([pem.trim().replace(/\n/g, "\r\n"), "\r\n"])).toEqual({ state: "done", text: pem.trim() });
  expect(read(["abcdefgh\r", "ijkl\r", "\r"])).toEqual({ state: "done", text: "abcdefgh\nijkl" });
  expect(read(["abc\x7fd", "\x04"])).toEqual({ state: "done", text: "abd" });
  expect(read(["abc", "\x03"]).state).toBe("quit");
});

test("house secret add|set: a variable under a harness's prefix is refused in plain words naming the harness, not as an invalid config", async () => {
  const config = tempDir();
  const state = tempDir();
  writeFileSync(join(config, "household.yaml"), "version: 4\nhouses:\n  work:\n    network: {allow: []}\n");
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "src", "cli", "main.ts"), ...args], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: config, HOUSEHOLD_STATE_DIR: state }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
    return `${out}${err}`;
  };
  const said = await run("secret", "add", "work", "x", "--host", "api.example.com", "--env", "CLAUDE_X", "--value", "ghp_x-0123456789");
  expect(said).toMatch(/CLAUDE_X starts with CLAUDE_, which harness [^:]+ keeps for itself: choose another variable/);
  expect(said).not.toContain("invalid config");
});

test("house workspace delete: refused while a credential source has accounts in it; --remove-accounts removes exactly those listed, --keep-accounts keeps them as orphans; house workspace create is refused while they are, house secret source prune frees the name", async () => {
  const { f, pem, said } = await running();
  expect((await f.api("POST", "/api/plugins/github-app/enable", {}))!.status).toBe(200);
  await waitFor(() => f.lines.some((line) => line.includes("plugin GitHub App (github-app 1.0.0) is on")), 10_000);
  const fields = [`appId=${APP_ID}`, `installationId=${INSTALLATION}`, "repositories=web"];
  for (const name of ["lab", "den"]) {
    expect((await f.api("POST", "/api/houses", { name }))!.status).toBe(201);
    await addSecretFrom(f.paths, name, "gh", { from: "github-app", env: "GH_TOKEN", set: fields }, piped(pem));
  }
  const del = (name: string, flags: Record<string, boolean> = {}) => runMore(f.paths, "workspace", ["delete", name], { "keep-files": true, ...flags });
  // As it is: refused, saying how.
  const firstWarned: string[] = [];
  const quiet = spyOn(console, "warn").mockImplementation((text: string) => void firstWarned.push(text));
  await expect(del("lab")).rejects.toThrow("workspace lab still has credential source accounts: remove them first (house workspace delete lab --remove-accounts, or the delete dialog)");
  quiet.mockRestore();
  // Which ones, said once beside it.
  expect(firstWarned).toEqual(["left: GitHub App: account 2000002"]);
  // Removed first, then deleted: said exactly.
  await del("lab", { "remove-accounts": true });
  expect(said.slice(-3)).toEqual([`removing GitHub App: account ${INSTALLATION}, then the workspace`, `credential source accounts removed: github-app ${INSTALLATION}`, "workspace 'lab' deleted"]);
  expect((await f.api("POST", "/api/houses", { name: "lab" }))!.status).toBe(201);
  // Kept as orphans: the name can't be made again (the daemon's create) until they are pruned.
  await del("den", { "keep-accounts": true });
  expect(said.at(-1)).toBe("workspace 'den' deleted (its credential source accounts kept as orphans: house secret source prune deletes them)");
  const created = (await f.api("POST", "/api/houses", { name: "den" }))!;
  expect([created.status, JSON.stringify(created.body)]).toEqual([400, expect.stringContaining("a workspace named den was deleted keeping its accounts of GitHub App: prune them first")]);
  await runSecretSources(f.paths, ["prune", "den"]);
  expect(said.slice(-2)).toEqual([`pruning GitHub App: account ${INSTALLATION}`, `removed github-app ${INSTALLATION}`]);
  expect((await f.api("POST", "/api/houses", { name: "den" }))!.status).toBe(201);
  await expect(del("x", { "remove-accounts": true, "keep-accounts": true })).rejects.toThrow("--remove-accounts or --keep-accounts, not both");
  // m10: removed, then not deleted (a reload held past the wait): the outcome said once, in the error's words; nothing
  // warned twice beside it.
  expect((await f.api("POST", "/api/houses", { name: "hut" }))!.status).toBe(201);
  await addSecretFrom(f.paths, "hut", "gh", { from: "github-app", env: "GH_TOKEN", set: fields }, piped(pem));
  const warned: string[] = [];
  const spied = spyOn(console, "warn").mockImplementation((text: string) => void warned.push(text));
  const gateway = f.gateway as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> };
  const reconcile = gateway.reconcile.bind(f.gateway);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  gateway.reconcile = async (...args: unknown[]) => { await gate; return reconcile(...args); };
  try {
    const refused = await del("hut", { "remove-accounts": true }).catch((error: Error) => error);
    expect((refused as Error).message).toBe(`removed github-app ${INSTALLATION}; secret gh now names an account that is gone; workspace hut was not deleted: Household is applying a change now; try again in a moment`);
    expect(warned.filter((line) => line.includes("removed"))).toEqual([]);
  } finally {
    release();
    gateway.reconcile = reconcile;
    spied.mockRestore();
  }
}, 60_000);
