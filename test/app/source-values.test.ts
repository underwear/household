import { expect, test } from "bun:test";
import { withClaudeCode } from "../plugins/claude-code-kit";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { placePets } from "../../src/app/agents";
import { configCheck } from "../../src/app/kinds";
import { petKeys } from "../../src/app/keys";
import { SourceValues, type SourceProvider, type SourceValuesDeps } from "../../src/app/source-values";
import type { CredentialSourceContribution, SourceOut, SourceRef } from "../../src/core/plugin";
import type { Household } from "../../src/core/household";
import { HouseholdError } from "../../src/core/errors";
import { ConfigStore } from "../../src/infra/config-store";
import { pruneSecrets, writeSecrets } from "../../src/infra/secrets";
import { withHttpKinds, withHttpPlatforms } from "../plugins/http-channel-kit";
import { VAULT_HOSTS } from "../plugins/fixture-source";
import { tempDir } from "../helpers";

/*
 * `SourceValues` (p4-design.md §5.2): a source's secret resolved in its own workspace, each source told what to keep
 * with a new generation; publications staged (redacted, the latest per ref), taken by the apply (never the marker), a
 * file only once a value comes; the commit takes what is staged as of the commit (N4); a publication between reloads
 * writes its file at once; a source turned off or failed withdrawn at once (N3). The gateway's side is
 * test/infra/mitm-server.test.ts; the host's, test/app/plugin-sources.test.ts.
 */

const KEY = "sk-ant-oat01-source-values-test-key";
const CONFIG = `version: 4\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: claude}\n  play:\n    network: {allow: []}\n    pets:\n      cat: {key: claude}\n`;
const GH = "secret.work.gh";
const REF: SourceRef = { target: "secret", house: "work", secret: "gh", account: "acct-1" };

async function household(secrets: { house: string; name: string; value: string; hosts: string[]; header?: string }[]): Promise<Household> {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, CONFIG);
  const config = new ConfigStore(path, withHttpKinds, [], configCheck(withClaudeCode(), undefined, withHttpPlatforms));
  // A source's marker as household.yaml would hold it: saved through Household's own path (`from`: a typed one is
  // refused), then as given (a hand-edited one may be anything).
  for (const { house, name, value, hosts, header } of secrets) {
    const marker = value.startsWith("household-source:");
    await config.addSecret(house, name, { ...(marker ? {} : { value }), hosts, env: `${name.toUpperCase()}_TOKEN`, ...(header ? { header } : {}) }, marker ? { from: { source: "vault", account: "acct-1" } } : {});
  }
  const loaded = await config.load();
  for (const { house, name, value } of secrets) loaded.houses.find((each) => each.name === house)!.secrets!.find((each) => each.name === name)!.value = value;
  return loaded;
}

/** A source "vault" of plugin "vault" (its accounts by workspace), and the frame over it. */
function frame(options: { accounts?: Map<string, string[]>; binding?: SourceValuesDeps["binding"]; identity?: SourceValuesDeps["identity"]; timers?: SourceValuesDeps["timers"]; writeRetryMs?: { base: number; max: number } } = {}) {
  const directory = tempDir();
  const lines: string[] = [];
  const marks: { plugin: string; slot: string; value: string; expiresAt?: number }[] = [];
  const keeps: { generation: number; refs: readonly SourceRef[]; out: SourceOut }[] = [];
  const accounts = options.accounts ?? new Map([["work", ["acct-1", "acct-2"]], ["play", ["acct-9"]]]);
  let now = 1_000_000;
  const contribution: CredentialSourceContribution = {
    id: "vault", flows: {},
    accounts: (house) => (accounts.get(house) ?? []).map((id) => ({ id, account: id, accountId: id, services: [], writable: [] })),
    keep: (generation, refs, out) => { keeps.push({ generation, refs, out }); },
  };
  const provider: SourceProvider = { plugin: "vault", pluginLabel: "Vault plugin", id: "vault", label: "Vault", hosts: VAULT_HOSTS, active: true, generation: 7, contribution, run: (_what, fn) => fn() };
  const values = new SourceValues({
    directory, sources: () => [provider],
    log: { info: (text) => lines.push(`info: ${text}`), warn: (text) => lines.push(`warn: ${text}`) },
    mark: (plugin, slot, value, expiresAt) => marks.push({ plugin, slot, value, ...(expiresAt === undefined ? {} : { expiresAt }) }),
    now: () => now,
    ...(options.binding ? { binding: options.binding } : {}),
    ...(options.identity ? { identity: options.identity } : {}),
    ...(options.timers ? { timers: options.timers } : {}),
    ...(options.writeRetryMs ? { writeRetryMs: options.writeRetryMs } : {}),
  });
  /** One apply as the daemon does it: prepare, the credentials, the gateway's files written and pruned, then the commit. */
  const apply = (config: Household, between?: () => void) => {
    const stage = values.prepare(config.houses);
    const credentials = petKeys(placePets(withClaudeCode(), config).placed, config.keys, new Map(), config.houses, stage);
    between?.();
    writeSecrets(directory, credentials.secrets);
    pruneSecrets(directory, Object.keys(credentials.secrets));
    stage.commit(credentials);
    return credentials;
  };
  const file = (name: string) => (existsSync(join(directory, name)) ? readFileSync(join(directory, name), "utf8") : undefined);
  return { values, provider, directory, lines, marks, keeps, accounts, apply, file, tick: (ms: number) => { now += ms; } };
}

test("a source's secret: its staged value, never the marker; its rules managed, filled on the hosts both name and refused on its others; no file until a value comes, then at once", async () => {
  const config = await household([
    { house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com", "github.com"] },
    { house: "work", name: "npm", value: "npm_literal-personal-token", hosts: ["registry.npmjs.org"] },
  ]);
  const f = frame();
  const credentials = f.apply(config);
  // Told what to keep: this workspace's secret, its account, a new generation.
  expect(f.keeps.map(({ generation, refs }) => ({ generation, refs }))).toEqual([{ generation: 1, refs: [REF] }]);
  // No value yet: no file, never the marker; the rule is built all the same (the gateway holds or refuses), only where
  // the source may fill it.
  expect(credentials.secrets).toEqual({ "key.claude": KEY, "secret.work.npm": "npm_literal-personal-token" });
  const rules = credentials.pets.find(({ pet }) => pet === "sibling")!.credentials;
  expect(rules.filter((rule) => rule.secret === GH)).toEqual([{ target: { host: "api.vault-fixture.com", port: 443 }, header: "authorization", prefix: "", secret: GH, strip: [], match: "household-secret-gh", managed: true }]);
  // On the secret's host its source gives no values for: a rule naming a file that is never written, said ended, so the
  // gateway refuses its placeholder there (never the value, never the placeholder sent on).
  expect(rules.filter((rule) => rule.match === "household-secret-gh" && rule.secret !== GH)).toEqual([{ target: { host: "github.com", port: 443 }, header: "authorization", prefix: "", secret: "unfilled.work.gh", strip: [], match: "household-secret-gh", managed: true }]);
  expect(f.values.outlook("unfilled.work.gh")).toEqual({ ended: true, elsewhere: true });
  expect(rules.find((rule) => rule.secret === "secret.work.npm")).toEqual({ target: { host: "registry.npmjs.org", port: 443 }, header: "authorization", prefix: "", secret: "secret.work.npm", strip: [], match: "household-secret-npm" });
  expect(f.file(GH)).toBeUndefined();
  expect(f.values.warnings()).toEqual(["secret work/gh: Vault gives values only for api.vault-fixture.com, uploads.vault-fixture.com: it is not filled in on github.com"]);
  // A value comes: its file at once, redacted from then on (its own slot, its expiry).
  f.keeps[0]!.out.publish(REF, "vault-token-one-0123456789", 2_000_000);
  expect(f.file(GH)).toBe("vault-token-one-0123456789");
  expect(f.file("unfilled.work.gh")).toBeUndefined();
  expect(f.values.outlook("unfilled.work.gh")).toEqual({ ended: true, elsewhere: true });
  // A managed file the rules in force don't name as a source's (none Household makes today): fail closed, no file used.
  expect(f.values.outlook("secret.work.unnamed")).toEqual({ none: true });
  expect(f.marks).toEqual([{ plugin: "vault", slot: "source/vault/work/gh", value: "vault-token-one-0123456789", expiresAt: 2_000_000 }]);
  // The marker is in no file, ever.
  for (const name of readdirSync(f.directory)) expect(readFileSync(join(f.directory, name), "utf8")).not.toContain("household-source:");
  // The next apply takes the value staged between reloads (it is not pruned).
  f.keeps[0]!.out.publish(REF, "vault-token-two-0123456789");
  const next = f.apply(config);
  expect(next.secrets[GH]).toBe("vault-token-two-0123456789");
  expect(f.file(GH)).toBe("vault-token-two-0123456789");
  expect(f.keeps.map(({ generation }) => generation)).toEqual([1, 2]);
});

test("refs are the secret's own workspace's: another workspace's account is never served, a publication for it ignored, doctor says so", async () => {
  const config = await household([
    { house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] },
    // The play workspace names work's account: not served there, whatever the source would give.
    { house: "play", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] },
    { house: "play", name: "odd", value: "household-source:Vault", hosts: ["api.vault-fixture.com"] },
    { house: "play", name: "gone", value: "household-source:elsewhere:acct-9", hosts: ["api.vault-fixture.com"] },
  ]);
  const f = frame();
  const credentials = f.apply(config);
  expect(f.keeps[0]!.refs).toEqual([REF]);
  const out = f.keeps[0]!.out;
  out.publish({ target: "secret", house: "play", secret: "gh", account: "acct-1" }, "stolen-across-workspaces-0123");
  out.publish({ target: "secret", house: "play", secret: "gh", account: "acct-1" }, "stolen-across-workspaces-0456");
  expect(f.file("secret.play.gh")).toBeUndefined();
  expect(credentials.secrets["secret.play.gh"]).toBeUndefined();
  // Its rule is there (the placeholder is never sent unfilled): the gateway is told its source isn't available.
  expect(credentials.pets.find(({ pet }) => pet === "cat")!.credentials.filter((rule) => rule.secret === "secret.play.gh")).toHaveLength(1);
  expect(f.values.outlook("secret.play.gh")).toEqual({ ended: true });
  expect(f.values.outlook("secret.play.odd")).toEqual({ ended: true });
  expect(f.values.outlook("secret.play.gone")).toEqual({ ended: true });
  expect(f.values.warnings()).toEqual([
    "secret play/gh: it names an account of Vault that is not this workspace's: requests that carry it are refused",
    "secret play/odd: its value names a credential source in a form Household can't read (household-source:<source>:<account>): requests that carry it are refused",
    "secret play/gone: it comes from credential source elsewhere, which no plugin installed provides: requests that carry it are refused",
  ]);
  // Ignored, said once (never the value).
  const ignored = f.lines.filter((line) => line.includes("what it gave was ignored"));
  expect(ignored).toEqual(["warn: credential source Vault: what it gave was ignored: it was not asked to keep a value for that secret"]);
  expect(JSON.stringify(f.lines)).not.toContain("stolen-across");
  expect(f.marks).toEqual([]);
});

test("generations: a superseded out, an ended plugin run, a ref not handed, a value a header can't carry: each ignored, said once", async () => {
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const f = frame();
  f.apply(config);
  f.apply(config);
  const [first, second] = f.keeps.map(({ out }) => out);
  // The first generation's out, after the second committed: superseded.
  first!.publish(REF, "late-from-generation-one-0123");
  expect(f.file(GH)).toBeUndefined();
  first!.renewing(REF, new Promise(() => {}));
  expect(f.values.outlook(GH)).toEqual({ none: true });
  // A value a header can't carry, or a marker, is refused.
  second!.publish(REF, "two words");
  second!.publish(REF, "household-source:vault:acct-2");
  second!.publish(REF, "expired-already-0123456789", 999_999);
  expect(f.file(GH)).toBeUndefined();
  // A ref it was not handed (another secret, another account of its own workspace): ignored.
  second!.publish({ ...REF, account: "acct-2" }, "not-handed-account-0123");
  second!.publish({ ...REF, secret: "other" }, "not-handed-secret-0123");
  second!.publish({ house: "work" } as SourceRef, "not-a-ref-at-all-0123");
  expect(f.file(GH)).toBeUndefined();
  // Its plugin's run ended (a new activation since): what the old run's out says is ignored.
  f.provider.generation = 8;
  second!.publish(REF, "from-an-ended-run-0123456");
  expect(f.file(GH)).toBeUndefined();
  f.provider.generation = 7;
  second!.publish(REF, "the-current-token-0123456");
  expect(f.file(GH)).toBe("the-current-token-0123456");
  expect(f.lines.filter((line) => line.includes("ignored")).map((line) => line.replace(/^warn: credential source Vault: what it gave was ignored: /, ""))).toEqual([
    "a later reload asked it again",
    "a value it gave for secret work/gh was refused: it has spaces, line breaks or characters a header can't carry",
    "a value it gave for secret work/gh was refused: it is a marker, not a value",
    "a value it gave for secret work/gh had expired already",
    "it was not asked to keep a value for that secret",
    "its run is over",
  ]);
  for (const value of ["late-from", "two words", "expired-already", "not-handed", "from-an-ended"]) expect(JSON.stringify(f.lines)).not.toContain(value);
});

test("a superseded out counts for nothing once a later reload is prepared, before that reload commits", async () => {
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const f = frame();
  f.apply(config);
  const first = f.keeps[0]!.out;
  first.publish(REF, "token-of-generation-one-0123");
  expect(f.file(GH)).toBe("token-of-generation-one-0123");
  // The next reload is prepared (generation 2 told what to keep); between its prepare and its commit, generation 1's out
  // speaks: neither its publication nor its withdrawal changes anything, then or at the commit.
  f.apply(config, () => {
    first.publish(REF, "late-from-generation-one-0456");
    expect(f.file(GH)).toBe("token-of-generation-one-0123");
    first.withdraw(REF);
    expect(f.file(GH)).toBe("token-of-generation-one-0123");
  });
  expect(f.file(GH)).toBe("token-of-generation-one-0123");
  expect(f.values.outlook(GH)).toEqual({});
  expect(f.marks.map(({ value }) => value)).toEqual(["token-of-generation-one-0123"]);
  expect(f.lines).toContain("warn: credential source Vault: what it gave was ignored: a later reload asked it again");
  expect(JSON.stringify(f.lines)).not.toContain("late-from");
});

test("N4: the commit writes what is staged as of the commit: a value published between prepare and commit is never overwritten by an older one", async () => {
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const f = frame();
  f.apply(config);
  f.keeps[0]!.out.publish(REF, "token-a-0123456789");
  // The next reload: its credentials are made with token A; token B comes while its policy is applied (after the
  // credentials were made, before the gateway's files are written), so the files are first written with A.
  const credentials = f.apply(config, () => { f.keeps[1]!.out.publish(REF, "token-b-0123456789"); });
  expect(credentials.secrets[GH]).toBe("token-a-0123456789");
  expect(f.file(GH)).toBe("token-b-0123456789");
  // And a withdrawal meanwhile: the commit leaves no file.
  f.apply(config, () => { f.keeps[2]!.out.withdraw(REF); });
  expect(f.file(GH)).toBeUndefined();
  expect(f.lines).toContain("warn: secret work/gh: its value from Vault was withdrawn: requests that carry it are answered without it until a new one comes");
});

test("withdrawal: a plugin turned off or failed has its values dropped and files deleted at once; requests told its source isn't available; on again, it counts from its next keep", async () => {
  const config = await household([
    { house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] },
    { house: "work", name: "npm", value: "npm_literal-personal-token", hosts: ["registry.npmjs.org"] },
  ]);
  const f = frame();
  f.apply(config);
  const out = f.keeps[0]!.out;
  out.publish(REF, "vault-token-live-0123456");
  expect(f.file(GH)).toBe("vault-token-live-0123456");
  f.values.ended("vault", "off");
  expect(f.file(GH)).toBeUndefined();
  expect(f.values.outlook(GH)).toEqual({ ended: true });
  expect(f.lines).toContain("warn: plugin Vault plugin: turned off: the values of its credential sources were withdrawn, and requests that carry their secrets are refused");
  // A literal secret is never withdrawn.
  expect(f.file("secret.work.npm")).toBe("npm_literal-personal-token");
  // What the ended run still says is ignored.
  out.publish(REF, "after-the-end-0123456789");
  expect(f.file(GH)).toBeUndefined();
  // A reload while it is off: no keep, nothing staged, still ended.
  f.provider.active = false;
  f.apply(config);
  expect(f.keeps).toHaveLength(1);
  expect(f.values.outlook(GH)).toEqual({ ended: true });
  expect(f.values.warnings()).toEqual(["secret work/gh: it comes from plugin Vault plugin, which is not on: requests that carry it are refused"]);
  // On again: what its new keep publishes counts.
  f.provider.active = true;
  f.provider.generation = 8;
  f.values.register("vault");
  f.apply(config);
  f.keeps[1]!.out.publish(REF, "vault-token-again-012345");
  expect(f.file(GH)).toBe("vault-token-again-012345");
  // Failed: the same, at once.
  f.values.ended("vault", "failed");
  expect(f.file(GH)).toBeUndefined();
  expect(f.lines.at(-1)).toBe("warn: plugin Vault plugin: not working: the values of its credential sources were withdrawn, and requests that carry their secrets are refused");
  expect(JSON.stringify(f.lines)).not.toContain("vault-token");
});

test("a file whose deletion failed is never what the gateway goes by: its keeper says the value is gone (withdrawn, expired, its plugin off)", async () => {
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const f = frame();
  f.apply(config);
  const out = f.keeps[0]!.out;
  out.publish(REF, "vault-token-stuck-0123456");
  expect(f.values.outlook(GH)).toEqual({});
  // The gateway's folder refuses deletions from now on: the file stays, the value in memory goes.
  chmodSync(f.directory, 0o500);
  try {
    out.withdraw(REF);
    expect(f.file(GH)).toBe("vault-token-stuck-0123456");
    expect(f.values.outlook(GH)).toEqual({ none: true });
    expect(f.lines).toContain("warn: secret work/gh: the gateway's copy of its value could not be removed: tried again until it can");
    // Its plugin turned off: the file still there, the gateway told its source isn't available.
    f.values.ended("vault", "off");
    expect(f.file(GH)).toBe("vault-token-stuck-0123456");
    expect(f.values.outlook(GH)).toEqual({ ended: true });
  } finally { chmodSync(f.directory, 0o700); }
});

test("renewing and expiry: a request waits while a new value is under way (until it comes, the renewal ends, or the caller's bound); an expired value goes", async () => {
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const f = frame();
  f.apply(config);
  const out = f.keeps[0]!.out;
  expect(f.values.outlook(GH)).toEqual({ none: true });
  let finish = () => {};
  out.renewing(REF, new Promise<void>((done) => { finish = done; }));
  const waiting = f.values.outlook(GH);
  expect("renewal" in waiting && waiting.renewal).toBeInstanceOf(Promise);
  let woke = false;
  void (waiting as { renewal: Promise<void> }).renewal.then(() => { woke = true; });
  out.publish(REF, "renewed-token-0123456789", 1_000_000 + 60_000);
  await Bun.sleep(1);
  expect(woke).toBe(true);
  expect(f.values.outlook(GH)).toEqual({}); // a value: the gateway reads it again
  finish();
  await Bun.sleep(1);
  // The caller's bound ends its wait.
  out.withdraw(REF);
  out.renewing(REF, new Promise<void>(() => {}));
  const hold = new AbortController();
  const held = f.values.outlook(GH, hold.signal) as { renewal: Promise<void> };
  let released = false;
  void held.renewal.then(() => { released = true; });
  hold.abort();
  await Bun.sleep(1);
  expect(released).toBe(true);
  out.renewing(REF, undefined);
  expect(f.values.outlook(GH)).toEqual({ none: true });
  // A value with an expiry goes when it runs out: its file deleted, said in fixed words.
  out.publish(REF, "short-lived-token-012345", 1_000_000 + 30);
  expect(f.file(GH)).toBe("short-lived-token-012345");
  // Its timer fires, the clock is read again: it goes once its expiry has passed.
  f.tick(31);
  await Bun.sleep(80);
  expect(f.file(GH)).toBeUndefined();
  expect(f.lines.at(-1)).toBe("warn: secret work/gh: its value from Vault expired: requests that carry it are answered without it until a new one comes");
  f.values.stop();
});

test("a secret gone, or naming another account, keeps no value; a source whose accounts can't be listed fills nothing", async () => {
  const f = frame();
  const before = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  f.apply(before);
  f.keeps[0]!.out.publish(REF, "token-for-acct-1-0123456");
  // The owner points it at the other account: the old value is not the new account's.
  const moved = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-2", hosts: ["api.vault-fixture.com"] }]);
  const credentials = f.apply(moved);
  expect(credentials.secrets[GH]).toBeUndefined();
  expect(f.file(GH)).toBeUndefined();
  expect(f.keeps[1]!.refs).toEqual([{ ...REF, account: "acct-2" }]);
  // Its accounts can't be listed: not filled, said.
  f.provider.contribution = { ...f.provider.contribution!, accounts: () => { throw new Error("unreadable"); } };
  f.apply(moved);
  expect(f.values.warnings()).toEqual(["secret work/gh: plugin Vault plugin could not list its accounts: requests that carry it are refused"]);
  expect(f.values.outlook(GH)).toEqual({ ended: true });
});

test("a literal secret (a personal token) is placed byte for byte as without any source: never parsed, staged or withdrawn", async () => {
  const config = await household([
    { house: "work", name: "github", value: "ghp_personal-token-0123456789", hosts: ["github.com", "api.github.com"] },
    { house: "work", name: "jira", value: "Basic dXNlcjp0b2tlbg==", hosts: ["jira.example.com"], header: "x-custom" },
  ]);
  const placed = placePets(withClaudeCode(), config).placed;
  const without = petKeys(placed, config.keys, new Map(), config.houses);
  const f = frame();
  const stage = f.values.prepare(config.houses);
  const withSources = petKeys(placed, config.keys, new Map(), config.houses, stage);
  expect(JSON.stringify(withSources)).toBe(JSON.stringify(without));
  expect(f.keeps[0]!.refs).toEqual([]);
  f.values.ended("vault", "failed");
  expect(JSON.stringify(petKeys(placed, config.keys, new Map(), config.houses, f.values.prepare(config.houses)))).toBe(JSON.stringify(without));
});

test("a source is told to keep only the secrets some agent about to be placed holds; the rest are resolved (and said) all the same", async () => {
  const config = await household([
    { house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] },
    { house: "play", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] },
  ]);
  const f = frame();
  const stage = f.values.prepare(config.houses, (house) => house === "play");
  expect(f.keeps[0]!.refs).toEqual([]);
  f.keeps[0]!.out.publish(REF, "not-asked-for-now-0123456");
  expect(stage.of("work", "gh")).toEqual({ hosts: [{ host: "api.vault-fixture.com", port: 443 }] });
  stage.commit({ pets: [], secrets: {} });
  expect(f.values.warnings()).toEqual(["secret play/gh: it names an account of Vault that is not this workspace's: requests that carry it are refused"]);
});

/** Bindings as `SourceAccounts.binding` gives them: a revision per account, moved by the test. */
function bindings() {
  const revisions = new Map<string, number>();
  let workspace = 0;
  return {
    binding: (provider: { plugin: string; id: string }, house: string, secret: string, account: string) => `${house}@${workspace}/${provider.plugin}/${account}#${revisions.get(account) ?? 0}/${secret}`,
    replace: (account: string) => revisions.set(account, (revisions.get(account) ?? 0) + 1),
    remake: () => { workspace++; },
  };
}

test("G1 v4.1: a source's secret's rules carry its binding; the gateway's keeper serves only that binding (a rule of another is ended); a literal rule never changes", async () => {
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }, { house: "work", name: "mine", value: "ghp_literal-0123456789", hosts: ["api.vault-fixture.com"] }]);
  const plain = frame();
  const literal = JSON.stringify(plain.apply(config).pets.flatMap((pet) => pet.credentials).filter((rule) => rule.secret === "secret.work.mine"));
  const b = bindings();
  const f = frame({ binding: b.binding });
  const rules = f.apply(config).pets.flatMap((pet) => pet.credentials);
  // The literal secret's rules: byte for byte what a frame without bindings makes.
  expect(JSON.stringify(rules.filter((rule) => rule.secret === "secret.work.mine"))).toBe(literal);
  expect(rules.filter((rule) => rule.secret === GH).map((rule) => rule.binding)).toEqual(["work@0/vault/acct-1#0/gh"]);
  f.keeps[0]!.out.publish(REF, "vault-token-one-0123456789");
  expect(f.values.outlook(GH, undefined, "work@0/vault/acct-1#0/gh")).toEqual({});
  // A rule of another binding (none, or an earlier workspace's of that name): ended, never the file.
  expect(f.values.outlook(GH)).toEqual({ ended: true });
  expect(f.values.outlook(GH, undefined, "work@9/vault/acct-1#0/gh")).toEqual({ ended: true });
});

test("G1 v4.1: a request held for a renewal across a rebind (the secret moved to another account in one apply) is ended, never handed the new account's token", async () => {
  const b = bindings();
  const f = frame({ binding: b.binding });
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const old = f.apply(config).pets.flatMap((pet) => pet.credentials).find((rule) => rule.secret === GH)!.binding;
  let finish!: () => void;
  f.keeps[0]!.out.renewing(REF, new Promise<void>((resolve) => { finish = resolve; }));
  const held = f.values.outlook(GH, new AbortController().signal, old) as { renewal?: Promise<void> };
  expect(held.renewal).toBeDefined();
  // The secret now names acct-2: the commit wakes the waiter, which asks again with its rule's binding.
  const moved = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-2", hosts: ["api.vault-fixture.com"] }]);
  f.apply(moved);
  f.keeps.at(-1)!.out.publish({ ...REF, account: "acct-2" }, "vault-token-other-account-0123");
  await held.renewal;
  expect(f.values.outlook(GH, undefined, old)).toEqual({ ended: true });
  finish();
  // The new rule gets the new account's value.
  const now = f.apply(moved).pets.flatMap((pet) => pet.credentials).find((rule) => rule.secret === GH)!.binding;
  expect(now).not.toBe(old);
  f.keeps.at(-1)!.out.publish({ ...REF, account: "acct-2" }, "vault-token-other-account-0123");
  expect(f.values.outlook(GH, undefined, now)).toEqual({});
});

test("G1 v4.1: a value published for an earlier binding is never staged into a later apply, nor served; a workspace made again under its name gets nothing of its namesake's", async () => {
  const b = bindings();
  const f = frame({ binding: b.binding });
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  f.apply(config);
  f.keeps[0]!.out.publish(REF, "vault-token-namesake-0123456789");
  expect(f.file(GH)).toBe("vault-token-namesake-0123456789");
  // The workspace deleted and made again under its name, the same account id there: another binding.
  b.remake();
  const credentials = f.apply(config);
  expect(credentials.secrets[GH]).toBeUndefined();
  expect(f.file(GH)).toBeUndefined();
  const rule = credentials.pets.flatMap((pet) => pet.credentials).find((each) => each.secret === GH)!;
  expect(f.values.outlook(GH, undefined, rule.binding)).toEqual({ none: true });
});

test("G1 v4.1: an account replaced (its key, its narrowing): a file of the earlier value is never served in place of a newer one whose write failed, though not expired", async () => {
  const b = bindings();
  const f = frame({ binding: b.binding, writeRetryMs: { base: 5, max: 20 } });
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const binding = f.apply(config).pets.flatMap((pet) => pet.credentials).find((rule) => rule.secret === GH)!.binding;
  const out = f.keeps[0]!.out;
  out.publish(REF, "vault-token-broad-0123456789", 1_000_000 + 3_600_000);
  expect(f.file(GH)).toBe("vault-token-broad-0123456789");
  const blocker = join(f.directory, `.${GH}.tmp`);
  mkdirSync(blocker, { recursive: true });
  try {
    // A renewal whose write fails: the earlier file of this same account, still valid, is used meanwhile (M7).
    out.publish(REF, "vault-token-broad-renewed-0123", 1_000_000 + 7_200_000);
    expect(f.values.outlook(GH, undefined, binding)).toEqual({});
    // The account narrowed (its form submitted again): its next value's write fails; the broader file is never served.
    f.values.changing("vault", "vault", "work", "acct-1");
    out.publish(REF, "vault-token-narrow-0123456789", 1_000_000 + 3_600_000);
    expect(f.file(GH)).toBe("vault-token-broad-0123456789");
    expect(f.values.outlook(GH, undefined, binding)).toEqual({ none: true });
  } finally { rmSync(blocker, { recursive: true, force: true }); }
  await Bun.sleep(60);
  expect(f.file(GH)).toBe("vault-token-narrow-0123456789");
  expect(f.values.outlook(GH, undefined, binding)).toEqual({});
  f.values.stop();
});

test("m5: a file that leaves the rules in force keeps no record of the value it held; none at all once Household stops", async () => {
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const f = frame();
  f.apply(config);
  f.keeps[0]!.out.publish(REF, "vault-token-kept-0123456789");
  const onDisk = (f.values as unknown as { onDisk: Map<string, unknown> }).onDisk;
  expect([...onDisk.keys()]).toEqual([GH]);
  f.apply(await household([]));
  expect(onDisk.size).toBe(0);
  f.apply(config);
  f.keeps.at(-1)!.out.publish(REF, "vault-token-kept-again-0123456789");
  expect(onDisk.size).toBe(1);
  f.values.stop();
  expect(onDisk.size).toBe(0);
});

test("a gateway file that could not be written after the commit is written again on its own once it can: no reload, no new value; said until then", async () => {
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const f = frame({ writeRetryMs: { base: 5, max: 20 } });
  f.apply(config);
  const out = f.keeps[0]!.out;
  const keeps = f.keeps.length;
  // The disk won't take the file for now (its temporary name is taken by a folder).
  const blocker = join(f.directory, `.${GH}.tmp`);
  mkdirSync(blocker, { recursive: true });
  try {
    // The value comes after the commit (an asynchronous mint): staged, but its file can't be written now.
    out.publish(REF, "vault-token-late-0123456789");
    expect(f.file(GH)).toBeUndefined();
    // No file of it on disk: the gateway is told there is none (a 503 to try again), never to read one.
    expect(f.values.outlook(GH)).toEqual({ none: true });
    expect(f.values.warnings()).toContain("secret work/gh: the gateway's copy of its value could not be written: tried again until it can");
    await Bun.sleep(30);
    expect(f.file(GH)).toBeUndefined();
  } finally { rmSync(blocker, { recursive: true, force: true }); }
  // The disk takes it again: written on its own, the warning gone, nothing asked of the source.
  await Bun.sleep(60);
  expect(f.file(GH)).toBe("vault-token-late-0123456789");
  expect(f.values.outlook(GH)).toEqual({});
  expect(f.values.warnings()).toEqual([]);
  expect(f.keeps.length).toBe(keeps);
  // A retry for a file no longer live is let go (its secret gone).
  mkdirSync(blocker, { recursive: true });
  try {
    out.publish(REF, "vault-token-again-0123456789");
    expect(f.values.warnings()).toHaveLength(1);
    f.apply(await household([]));
  } finally { rmSync(blocker, { recursive: true, force: true }); }
  expect(f.values.warnings()).toEqual([]);
  f.values.stop();
});

test("a value published for longer than a timer can wait stays in use until its own expiry: the timer's end is checked against the clock and rearmed", async () => {
  const fired: { fn: () => void; ms: number }[] = [];
  const timers = { set: (fn: () => void, ms: number) => { const timer = { fn, ms }; fired.push(timer); return timer; }, clear: (handle: unknown) => { const at = fired.indexOf(handle as never); if (at >= 0) fired.splice(at, 1); } };
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const f = frame({ timers });
  f.apply(config);
  const day = 24 * 3600_000;
  f.keeps[0]!.out.publish(REF, "vault-token-thirty-days-0123", 1_000_000 + 30 * day);
  const cap = 2_147_483_647;
  expect(fired.map((each) => each.ms)).toEqual([cap]);
  // The timer's longest wait passes: still in use, watched again for what is left.
  f.tick(cap);
  fired.shift()!.fn();
  expect(f.file(GH)).toBe("vault-token-thirty-days-0123");
  expect(fired.map((each) => each.ms)).toEqual([30 * day - cap]);
  // Its own expiry: gone.
  f.tick(30 * day - cap);
  fired.shift()!.fn();
  expect(f.file(GH)).toBeUndefined();
  expect(f.lines.at(-1)).toBe("warn: secret work/gh: its value from Vault expired: requests that carry it are answered without it until a new one comes");
});

test("a failed rotation never serves an expired file: the old one is used only while it is valid, then none until the new one is written", async () => {
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const f = frame({ writeRetryMs: { base: 5, max: 20 } });
  f.apply(config);
  const out = f.keeps[0]!.out;
  out.publish(REF, "vault-token-first-0123456789", 1_000_000 + 60_000);
  expect(f.file(GH)).toBe("vault-token-first-0123456789");
  const blocker = join(f.directory, `.${GH}.tmp`);
  mkdirSync(blocker, { recursive: true });
  try {
    // The next value can't be written: the old file, still valid, is what the gateway uses meanwhile.
    out.publish(REF, "vault-token-second-0123456789", 1_000_000 + 120_000);
    expect(f.file(GH)).toBe("vault-token-first-0123456789");
    expect(f.values.outlook(GH)).toEqual({});
    // Past the old one's expiry: never read again.
    f.tick(61_000);
    expect(f.values.outlook(GH)).toEqual({ none: true });
  } finally { rmSync(blocker, { recursive: true, force: true }); }
  // The write goes through: the new value, used.
  await Bun.sleep(60);
  expect(f.file(GH)).toBe("vault-token-second-0123456789");
  expect(f.values.outlook(GH)).toEqual({});
  // Withdrawn: none.
  out.withdraw(REF);
  expect(f.values.outlook(GH)).toEqual({ none: true });
  f.values.stop();
});

test("H17: the live rule is served only while its binding is the account's as it is now (a staged value and a file both); an account unsettled is said as such, never as records that can't be read", async () => {
  const b = bindings();
  let unsettled = false;
  const binding: SourceValuesDeps["binding"] = (provider, house, secret, account) => {
    if (unsettled) throw new HouseholdError(`Household could not record how the last change of account ${account} ended: its secrets get nothing until it does; turn its plugin off and on to settle it, or remove the account (and the secrets that use it) and add it again`);
    return b.binding(provider, house, secret, account);
  };
  const f = frame({ binding });
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const rule = f.apply(config).pets.flatMap((pet) => pet.credentials).find((each) => each.secret === GH)!.binding;
  f.keeps[0]!.out.publish(REF, "vault-token-broad-0123456789");
  expect(f.values.outlook(GH, undefined, rule)).toEqual({});
  // The account removed and added again (another incarnation), no apply since: its staged value and its file, though
  // equal to what the rule was made for, never served.
  b.replace("acct-1");
  expect(f.file(GH)).toBe("vault-token-broad-0123456789");
  expect(f.values.outlook(GH, undefined, rule)).toEqual({ none: true });
  // Unsettled: refused at once, and said in its own words.
  unsettled = true;
  expect(f.values.outlook(GH, undefined, rule)).toEqual({ none: true });
  f.apply(config);
  expect(f.values.warnings().join("\n")).toContain("could not record how the last change");
  expect(f.values.warnings().join("\n")).not.toContain("can't be read now");
});

test("M29: a marker is served only from the account as it was right before its config was read: one that had none then, or another since, is withheld (said), the same one served", async () => {
  let revision: string | undefined = "r1";
  const f = frame({ binding: (provider, house, secret, account) => `${house}/${provider.plugin}/${account}#${revision}/${secret}`, identity: () => revision });
  const config = await household([{ house: "work", name: "gh", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"] }]);
  const ruleOf = (identities: ReadonlyMap<string, string>) => {
    const stage = f.values.prepare(config.houses, () => true, identities);
    const credentials = petKeys(placePets(withClaudeCode(), config).placed, config.keys, new Map(), config.houses, stage);
    stage.commit(credentials);
    return credentials.pets.flatMap((pet) => pet.credentials).find((rule) => rule.secret === GH);
  };
  const key = "vault\nvault\nwork\nacct-1";
  // The same incarnation: bound.
  expect(ruleOf(new Map([[key, "r1"]]))?.binding).toBe("work/vault/acct-1#r1/gh");
  // Another since the read (removed and added again), or none then: withheld, said.
  revision = "r2";
  expect(ruleOf(new Map([[key, "r1"]]))?.binding).toBeUndefined();
  expect(f.values.warnings().join("\n")).toContain("account acct-1 of Vault changed since household.yaml was read: it gets nothing until Household reads it again");
  expect(ruleOf(new Map())?.binding).toBeUndefined();
  // A read after the change: bound again.
  expect(ruleOf(new Map([[key, "r2"]]))?.binding).toBe("work/vault/acct-1#r2/gh");
});
