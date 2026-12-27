import { expect, test } from "bun:test";
import { SOURCE_FLOWS_MAX, SourceAccounts, SourceAccountsRefusal, sourceUnavailable, StaleWorkspaceError } from "../../src/app/source-accounts";
import * as frame from "../../src/app/source-accounts";
import type { SourceProvider } from "../../src/app/source-values";
import { HouseholdError } from "../../src/core/errors";
import type { CredentialSourceContribution, DescribedCredentialSource, PluginContext, PluginLib, PluginState } from "../../src/core/plugin";
import { VAULT_HOSTS, vaultPlugin, VaultService } from "../plugins/fixture-source";
import { INITIAL_REVISION, MemorySourceHouseStore, type SourceHouseStore } from "../../src/infra/source-house-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { waitFor } from "../helpers";

/*
 * Core's frame around the accounts of plugins' credential sources (G2 v4.1, app/source-accounts.ts), over the Vault
 * fixture's own code: an account added by the source's form (its fields checked, its secret field redacted from the
 * moment it arrives and never echoed), listed with only the form's non-secret fields, removed only through the plugin
 * (refused while a secret names it or its plugin is off). Nothing is ever deleted but on the owner's word about specific
 * accounts; requests are bound to the workspace's revision; a workspace with accounts, or a name with orphans, is
 * refused; a late plugin call holds its workspace's turn until it settles.
 */

const SECRET = "-----BEGIN TEST KEY-----\nAAAABBBBCCCCDDDDEEEEFFFF0123456789\n-----END TEST KEY-----";

interface KitOptions { readWaitMs?: number; state?: PluginState; active?: boolean; noDisconnect?: boolean; houses?: SourceHouseStore; checkpoint?: () => void; houseExists?: (house: string, guard?: () => void) => Promise<boolean>; secretsOf?: (house: string) => Promise<readonly { name: string; value: string }[]>; deadlineMs?: number; boot?: string; plugin?: string }

function kit(options: KitOptions = {}) {
  const service = new VaultService();
  service.noDisconnect = options.noDisconnect ?? false;
  const plugin = vaultPlugin(service);
  const described = plugin.describe!({} as PluginLib).credentialSources![0] as DescribedCredentialSource;
  const contribution = (plugin.activate!({} as PluginContext) as { credentialSources: CredentialSourceContribution[] }).credentialSources[0]!;
  const marks = new Map<string, string>();
  const released: string[] = [];
  const troubles: string[] = [];
  const lines: string[] = [];
  const changes: string[] = [];
  /** The workspaces whose secrets were asked to be applied again (`refresh`), in order. */
  const refreshes: string[] = [];
  let on = options.active ?? true;
  let state: PluginState = options.state ?? "active";
  /** What `accounts` gives in place of the plugin's list, while set (a misbehaving plugin). */
  let list: (() => unknown) | undefined;
  let finish = Promise.withResolvers<void>();
  let pluginId = options.plugin ?? "vault";
  const houses = options.houses ?? new MemorySourceHouseStore();
  const provider = (): SourceProvider => ({
    plugin: pluginId, pluginLabel: "Vault plugin", id: "vault", label: on ? described.label : "Vault plugin", hosts: VAULT_HOSTS, state, active: on,
    ...(on ? { described, contribution: { ...contribution, accounts: (house: string) => (list ? list() : contribution.accounts(house)) as never }, generation: 1, finished: finish.promise } : {}),
    // A call within its deadline, as the host's: a promise that outlives it is refused (it may go on underneath).
    run: <T>(_what: string, fn: () => T, ms?: number): T => {
      const result = fn();
      if (!ms || !(result instanceof Promise)) return result;
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([result, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new HouseholdError("did not finish in time")), ms); })]).finally(() => clearTimeout(timer)) as T;
    },
  });
  const make = (boot = options.boot) => new SourceAccounts({
    sources: () => [provider()],
    mark: (_plugin, slot, value) => { marks.set(slot, value); },
    unmark: (_plugin, slot) => { released.push(slot); },
    trouble: (_plugin, reason) => { troubles.push(reason); },
    // What the daemon's redactor does with the marks: every value marked now taken out.
    redact: (text) => [...marks.values()].reduce((out, value) => out.split(value).join("[redacted]"), text),
    log: (line) => lines.push(line),
    houses,
    changing: (pluginOf, source, house, account) => changes.push(`${pluginOf}/${source}/${house}/${account}`),
    refresh: (house) => { refreshes.push(house); },
    ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
    ...(options.houseExists ? { houseExists: options.houseExists } : {}),
    ...(options.secretsOf ? { secretsOf: options.secretsOf } : {}),
    ...(options.deadlineMs ? { deadlineMs: options.deadlineMs } : {}),
    ...(options.readWaitMs ? { readWaitMs: options.readWaitMs } : {}),
    ...(boot ? { boot } : {}),
  });
  // The fixture's own accounts as if each was added through Household (as every real one is): settled.
  for (const [house, ids] of service.accounts) for (const id of ids) { try { houses.bumpAccount("vault", "vault", house, id); } catch { /* a test's failing store */ } }
  const accounts = make();
  const rev = (house: string) => accounts.revision(house);
  return {
    service, accounts, houses, marks, released, troubles, lines, changes, refreshes, rev, restarted: () => make(`another run ${Math.random()}`),
    connect: (house: string, fields: Record<string, unknown>, revision = rev(house)) => accounts.connect("vault", house, { fields }, revision),
    /** The version of account `account` of `house` as the list shows it now. */
    version: (house: string, account: string) => accounts.summariesNow(house, [])[0]!.accounts.find((each) => each.id === account)?.version ?? "none",
    /**
     * Account `account` changed as an owner changes one now: removed (as listed now, unless given), then added again with
     * its new scope (a new incarnation).
     */
    update: async (house: string, account: string, scope: string, revision = rev(house), version?: string) => {
      await accounts.remove("vault", house, account, [], revision, version ?? accounts.summariesNow(house, [])[0]!.accounts.find((each) => each.id === account)?.version ?? "none");
      return accounts.connect("vault", house, { fields: { name: account, scope } }, rev(house));
    },
    remove: (house: string, account: string, users: readonly string[] = [], revision = rev(house), version?: string) => accounts.remove("vault", house, account, users, revision, version ?? accounts.summariesNow(house, [])[0]!.accounts.find((each) => each.id === account)?.version ?? "none"),
    off: (how: PluginState = "disabled") => { on = false; state = how; }, on: () => { on = true; state = "active"; },
    list: (given: (() => unknown) | undefined) => { list = given; },
    finish: () => { finish.resolve(); finish = Promise.withResolvers<void>(); },
    claimedBy: (id: string) => { pluginId = id; },
  };
}

/** A promise and its release, for a plugin call held. */
function gate() { let release!: () => void; const promise = new Promise<void>((resolve) => { release = resolve; }); return { promise, release }; }

test("an account added by a source's form: its fields checked by key, its secret field redacted before the plugin has it and handed over once, never echoed", async () => {
  const k = kit();
  // A field the form has not, or of the wrong type: refused by key, never with what was given.
  for (const fields of [{ name: "acct-3", other: SECRET }, { name: 7, secret: SECRET }]) {
    const refused = await k.connect("work", fields).catch((error: unknown) => error as Error);
    expect(refused).toBeInstanceOf(HouseholdError);
    expect((refused as Error).message).toStartWith("Check the Vault form: ");
    expect((refused as Error).message).not.toContain(SECRET);
  }
  expect(k.service.submitted).toEqual([]);
  const made = await k.connect("work", { name: "acct-3", secret: SECRET });
  expect(made).toEqual({ account: "acct-3", label: "Vault acct-3" });
  // Handed over once, marked in a slot of its own while the flow ran, then let go (redacted an hour more by the host).
  expect(k.service.submitted).toEqual([{ name: "acct-3", secret: SECRET }]);
  expect([...k.marks.entries()]).toEqual([[expect.stringMatching(/^connect\/source\/vault\/[A-Za-z0-9_-]+\/secret$/), SECRET]]);
  expect(k.released).toEqual([...k.marks.keys()]);
  expect(k.lines).toEqual(["credential source Vault: an account was added in workspace work"]);
  // The gateway told once it settled, for that account alone (an earlier value's file is never served in place of the new one's).
  expect(k.changes).toEqual(["vault/vault/work/acct-3"]);
  // Listed, with the secrets that name it; a form's secret field never shown back, whatever the plugin's view says.
  k.service.view = () => ({ fields: { name: "shown", secret: SECRET, unknown: "dropped" }, trouble: `no token: ${SECRET}` });
  const [summary] = k.accounts.summariesNow("work", [{ name: "gh", value: "household-source:vault:acct-3" }, { name: "mine", value: "ghp_literal-token" }]);
  expect(summary!.flows).toEqual([{ kind: "form", label: "Add a vault account", fields: [{ key: "name", label: "Account", type: "string", maxLength: 40 }, { key: "secret", label: "Its secret", type: "string", secret: true, multiline: true }, { key: "scope", label: "Scope", type: "string", maxLength: 40 }] }]);
  expect(summary!.accounts.find((each) => each.id === "acct-3")).toEqual({ id: "acct-3", account: "Vault acct-3", fields: { name: "shown" }, trouble: "no token: [redacted]", secrets: ["gh"], version: expect.any(String) });
  expect(summary!.revision).toBe(k.rev("work"));
  expect(JSON.stringify(summary)).not.toContain(SECRET.slice(30, 60));
  // A form the source has not: refused.
  await expect(k.accounts.connect("vault", "work", { flow: "oauth", fields: {} }, k.rev("work"))).rejects.toThrow("Vault's accounts are added with its form");
});

test("a plugin's refusal of a form is shown in its own words with the form's secret taken out; anything else in fixed words", async () => {
  const k = kit();
  k.service.failSubmit = (fields) => new HouseholdError(`the vault refused ${String(fields.secret)}`);
  await expect(k.connect("work", { name: "acct-4", secret: SECRET })).rejects.toThrow("the vault refused [redacted]");
  k.service.failSubmit = () => new Error(`internal: ${SECRET}`);
  await expect(k.connect("work", { name: "acct-4", secret: SECRET })).rejects.toThrow(/^The Vault account could not be added$/);
  // A result core can't take: refused, the plugin degraded.
  k.service.failSubmit = undefined;
  await expect(k.connect("work", { name: "no good id!", secret: SECRET })).rejects.toThrow("Vault's account was refused: plugin Vault plugin's it gave a connection without a usable id");
  expect(k.troubles).toEqual(["its account's result was refused: it gave a connection without a usable id"]);
});

test("at most a few accounts of one source are being added at once (across workspaces: within one, adds run one after another)", async () => {
  const k = kit();
  const held = gate();
  k.service.hold = held.promise;
  const started = Array.from({ length: SOURCE_FLOWS_MAX }, (_, n) => k.connect(`w${n}`, { name: `acct-${10 + n}` }));
  await Bun.sleep(5);
  await expect(k.connect("w9", { name: "acct-20" })).rejects.toThrow("Too many Vault accounts being added at once; try again in a moment");
  held.release();
  k.service.hold = undefined;
  expect((await Promise.all(started)).map((each) => each.account)).toEqual(["acct-10", "acct-11", "acct-12", "acct-13"]);
  expect((await k.connect("w9", { name: "acct-20" })).account).toBe("acct-20");
});

test("removing an account: through the plugin (what it kept deleted), refused while a secret names it, while its plugin is off, or for one the workspace hasn't", async () => {
  const k = kit();
  await k.connect("work", { name: "acct-3", secret: SECRET });
  expect(k.service.kept.get("work/acct-3")).toBe(SECRET);
  await expect(k.remove("work", "acct-3", ["gh"])).rejects.toThrow("Vault account acct-3 is used by secret gh: remove it first (its name is free then, to add it again from another account)");
  await expect(k.remove("play", "acct-3")).rejects.toThrow("no Vault account acct-3 in workspace play");
  k.off();
  await expect(k.remove("work", "acct-3")).rejects.toThrow("Vault plugin can't be used now: not available: needs plugin Vault plugin (off)");
  expect(k.service.kept.get("work/acct-3")).toBe(SECRET);
  k.on();
  await k.remove("work", "acct-3");
  expect(k.service.kept.has("work/acct-3")).toBe(false);
  expect(k.service.accounts.get("work")).toEqual(["acct-1", "acct-2"]);
  expect(k.lines.at(-1)).toBe("credential source Vault: account acct-3 was removed from workspace work");
  // A plugin without disconnect: its accounts stay, and the owner is told why.
  const old = kit({ noDisconnect: true });
  await expect(old.remove("work", "acct-1")).rejects.toThrow("plugin Vault plugin can't remove its accounts");
  expect(old.service.accounts.get("work")).toEqual(["acct-1", "acct-2"]);
});

test("a secret from a source names an account of that same workspace, while its plugin is on", () => {
  const k = kit();
  expect(k.accounts.check("vault", "work", "acct-1")).toEqual({ hosts: VAULT_HOSTS, label: "Vault" });
  expect(() => k.accounts.check("vault", "work", "acct-9")).toThrow("no Vault account acct-9 in workspace work: add it first (its form), then the secret");
  expect(() => k.accounts.check("nothing", "work", "acct-1")).toThrow("no credential source nothing: no plugin installed provides it");
  k.off("failed");
  expect(() => k.accounts.check("vault", "work", "acct-1")).toThrow("not available: needs plugin Vault plugin (not working)");
});

test("where a secret from a source gets its value, in the owner's words: from it, its account's trouble, or why it gets none", () => {
  const k = kit();
  expect(k.accounts.secretSource("work", "ghp_literal-token")).toBeUndefined();
  expect(k.accounts.secretSource("work", "household-source:vault:acct-1")).toEqual({ source: "vault", label: "Vault", account: "acct-1", accountLabel: "Vault acct-1" });
  k.service.view = () => ({ trouble: "no new token since 10:00" });
  expect(k.accounts.secretSource("work", "household-source:vault:acct-1")).toEqual({ source: "vault", label: "Vault", account: "acct-1", accountLabel: "Vault acct-1", trouble: "no new token since 10:00" });
  expect(k.accounts.secretSource("work", "household-source:vault:acct-9")).toEqual({ source: "vault", label: "Vault", account: "acct-9", unavailable: "not available: Vault has no account acct-9 in this workspace" });
  expect(k.accounts.secretSource("work", "household-source:other:acct-1")).toEqual({ source: "other", label: "other", account: "acct-1", unavailable: "not available: no plugin installed provides other" });
  k.off();
  expect(k.accounts.secretSource("work", "household-source:vault:acct-1")).toEqual({ source: "vault", label: "Vault plugin", account: "acct-1", unavailable: "not available: needs plugin Vault plugin (off)" });
  // Off: its accounts aren't listed (kept, unread), and why is said.
  expect(k.accounts.summariesNow("work", [])).toEqual([{ id: "vault", label: "Vault plugin", plugin: "vault", pluginLabel: "Vault plugin", hosts: VAULT_HOSTS, unavailable: "not available: needs plugin Vault plugin (off)", flows: [], accounts: [], revision: INITIAL_REVISION }]);
  expect(sourceUnavailable(undefined, "x")).toBe("not available: no plugin installed provides x");
});

test("v4: nothing deletes an account but the owner's word: no cleanup on a workspace's deletion, no queue, no grace, no compensation", () => {
  const k = kit();
  for (const name of ["noteConfig", "readMark", "recheckLater", "confirmHouse", "follow", "registered", "hidden", "instance", "deleteWorkspace", "forgetHouse", "disconnectQuietly"]) expect((k.accounts as unknown as Record<string, unknown>)[name]).toBeUndefined();
  expect((frame as Record<string, unknown>).LATE_CALL_MAX_MS).toBeUndefined();
});

test("v4.1 (1): the workspace revision: never had twice, replaced by each creation and deletion through Household, checked within the turn", async () => {
  const k = kit();
  expect(k.rev("work")).toBe(INITIAL_REVISION);
  const asked = k.rev("work");
  // A creation of the name (a workspace deleted, made again): the revision moves, and never comes back.
  const created = k.accounts.createGuard("work");
  created.beforeWrite();
  expect(created.revision()).toBe(k.rev("work"));
  const seen = new Set([asked, k.rev("work")]);
  for (let n = 0; n < 20; n++) { k.accounts.deleteGuard("work", k.rev("work")).beforeWrite(); seen.add(k.rev("work")); }
  expect(seen.size).toBe(22);
  // Work bound to the earlier one: refused, nothing done.
  for (const stale of [k.connect("work", { name: "acct-3" }, asked), k.remove("work", "acct-1", [], asked)]) {
    const refused = await stale.catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(StaleWorkspaceError);
    expect((refused as Error).message).toBe("workspace work was deleted or made again since this was asked: nothing was done; look again");
  }
  expect(k.service.submitted).toEqual([]);
  expect(k.service.disconnects).toEqual([]);
  // A deletion's guard, under the config's lock: refused when the revision moved (a duplicate DELETE), else it moves it.
  const now = k.rev("work");
  expect(() => k.accounts.deleteGuard("work", asked).beforeWrite()).toThrow(StaleWorkspaceError);
  expect(k.rev("work")).toBe(now);
  k.accounts.deleteGuard("work", now).beforeWrite();
  expect(k.rev("work")).not.toBe(now);
  // An edit bound to a revision (the secret's marker written): refused once it moved.
  expect(() => k.accounts.stillGuard("work", now)()).toThrow(StaleWorkspaceError);
});

test("v4.1 (1): the revision is checked again under the config's lock as an account is added (a workspace made again between the turn's check and the add)", async () => {
  let remake: (() => void) | undefined;
  const k = kit({ houseExists: async (_house, guard) => { remake?.(); guard?.(); return true; } });
  const asked = k.rev("work");
  remake = () => k.accounts.createGuard("work").beforeWrite();
  await expect(k.connect("work", { name: "acct-3" }, asked)).rejects.toThrow(StaleWorkspaceError);
  expect(k.service.submitted).toEqual([]);
});

test("v4 (2): a workspace is never deleted while a record of accounts in it stands, unless the owner keeps them; the guard runs under the config's lock", async () => {
  const k = kit();
  await k.connect("work", { name: "acct-3" });
  expect(() => k.accounts.deleteGuard("work", k.rev("work")).beforeWrite()).toThrow("workspace work still has credential source accounts: remove them first (or delete it keeping them)");
  const kept = k.rev("work");
  k.accounts.deleteGuard("work", kept, true).beforeWrite();
  expect(k.rev("work")).not.toBe(kept);
  // Kept: nothing deleted.
  expect(k.service.accounts.get("work")).toContain("acct-3");
  expect(k.service.disconnects).toEqual([]);
});

test("v4 (3): a name is never created through Household while a record of accounts in it stands (an empty one too); records that can't be read refuse", async () => {
  const k = kit();
  await k.connect("lab", { name: "acct-3" });
  expect(() => k.accounts.createGuard("lab").beforeWrite()).toThrow("a workspace named lab was deleted keeping its accounts of Vault: prune them first (house secret source prune lab, or Plugins → orphaned accounts), or add the workspace back to household.yaml by hand to keep them");
  // A first add that failed leaves an empty record: the name stays refused until it is cleared.
  k.service.failSubmit = () => new HouseholdError("refused");
  await expect(k.connect("new", { name: "acct-5" })).rejects.toThrow("refused");
  expect(k.houses.tracks().filter((row) => row.house === "new")).toEqual([{ owner: "vault", source: "vault", house: "new", createdAt: expect.any(Number), revision: expect.any(String) }]);
  expect(() => k.accounts.createGuard("new").beforeWrite()).toThrow("a workspace named new was deleted keeping");
  const broken = kit({ houses: { ...new MemorySourceHouseStore(), readable: () => false } as unknown as SourceHouseStore });
  expect(() => broken.accounts.createGuard("x").beforeWrite()).toThrow("Household's records of credential sources' accounts can't be read now");
});

test("v4.1 (3): a record is written before the plugin's first possible write, bound to the plugin that keeps it, even when the add fails or times out", async () => {
  const k = kit({ deadlineMs: 20 });
  const held = gate();
  k.service.hold = held.promise;
  let tracked: unknown[] = [];
  k.service.failSubmit = () => { tracked = k.houses.tracks(); return new HouseholdError("no"); };
  const adding = k.connect("work", { name: "acct-3" }).catch((error: Error) => error);
  await Bun.sleep(40);
  expect(((await adding) as Error).message).toBe("Vault did not answer in time: the account may have been added; look again (refresh) before trying again");
  held.release();
  k.service.hold = undefined;
  await Bun.sleep(5);
  expect(tracked).toEqual([{ owner: "vault", source: "vault", house: "work", createdAt: expect.any(Number), revision: expect.any(String) }]);
  expect(k.houses.tracks() as unknown[]).toEqual(tracked);
});

test("v4.1 (3): a record is cleared only by its own plugin's whole, valid, empty list, within the turn; an invalid, throwing or off list keeps it", async () => {
  const k = kit();
  await k.connect("lab", { name: "acct-3" });
  k.service.accounts.set("lab", ["acct-3"]);
  // Prune with the plugin listing something it can't read: nothing cleared.
  for (const bad of [() => null, () => [{ id: 7 }], () => { throw new Error("no"); }]) {
    k.list(bad);
    const view = k.accounts.orphansNow([])[0]!;
    expect(view.unknown).toEqual([{ source: "vault", label: "Vault", plugin: "vault", why: expect.stringMatching(/plugin Vault plugin (could not list them|gave a list Household can't read|gave an account Household can't read)/) }]);
    await k.accounts.prune("lab", view.consent, async () => ({ houses: [], conclusive: true }));
    expect(k.houses.tracks().map((row) => row.house)).toEqual(["lab"]);
  }
  k.list(undefined);
  // Another plugin claiming the source's id: its list (empty or not) never clears the first one's record.
  k.claimedBy("other-vault");
  k.service.accounts.set("lab", []);
  const claimed = k.accounts.orphansNow([])[0]!;
  expect(claimed.unknown).toEqual([{ source: "vault", label: "vault", plugin: "vault", why: "not available: plugin vault, which kept them, is not installed" }]);
  await k.accounts.prune("lab", claimed.consent, async () => ({ houses: [], conclusive: true }));
  expect(k.houses.tracks()).toEqual([{ owner: "vault", source: "vault", house: "lab", createdAt: expect.any(Number), revision: expect.any(String) }]);
  // Its own plugin back, whole and empty: cleared.
  k.claimedBy("vault");
  const own = k.accounts.orphansNow([])[0]!;
  expect(own.sources).toEqual([{ source: "vault", label: "Vault", plugin: "vault", accounts: [] }]);
  await k.accounts.prune("lab", own.consent, async () => ({ houses: [], conclusive: true }));
  expect(k.houses.tracks()).toEqual([]);
  expect(k.accounts.orphansNow([])).toEqual([]);
});

test("v4.1 (3): the last account removed on the owner's word clears the record (its plugin's list whole and empty)", async () => {
  const k = kit();
  await k.connect("lab", { name: "acct-3" });
  k.service.accounts.set("lab", ["acct-3"]);
  await k.remove("lab", "acct-3");
  expect(k.houses.tracks()).toEqual([]);
});

test("v4.1 (2): consent names exact accounts: it changes when one is added, changed, removed, the workspace's revision moves, or Household restarts; an add never replaces", async () => {
  const k = kit({ boot: "run-1" });
  const consent = () => k.accounts.inventoryNow("work").consent;
  const first = consent();
  expect(consent()).toBe(first);
  expect(k.accounts.inventoryNow("work")).toEqual({ house: "work", revision: INITIAL_REVISION, consent: first, sources: [{ source: "vault", label: "Vault", plugin: "vault", accounts: [{ id: "acct-1", account: "Vault acct-1" }, { id: "acct-2", account: "Vault acct-2" }] }], unknown: [] });
  await k.connect("work", { name: "acct-3" });
  const added = consent();
  expect(added).not.toBe(first);
  // Changed (its update): another consent. Added again with the same id: refused (an add never replaces).
  await expect(k.connect("work", { name: "acct-3" })).rejects.toThrow("The Vault account could not be added");
  expect(k.service.kept.size).toBe(0);
  // Even a refused attempt moved the source's mutation revision (it could have changed something): another consent.
  expect(consent()).not.toBe(added);
  await k.update("work", "acct-3", "narrower");
  const replaced = consent();
  expect(replaced).not.toBe(added);
  await k.remove("work", "acct-3");
  // The same ids as first reviewed, but the source's accounts changed meanwhile (its mutation revision): another consent.
  const removed = consent();
  expect([first, added, replaced]).not.toContain(removed);
  // An account of those changed: another consent.
  await k.update("work", "acct-1", "narrower");
  expect(consent()).not.toBe(first);
  // The workspace's revision moved (deleted keeping them, made again by hand): another consent.
  k.accounts.deleteGuard("work", k.rev("work"), true).beforeWrite();
  expect(consent()).not.toBe(removed);
  // Another run of Household: another consent for the same accounts.
  expect(k.restarted().inventoryNow("work").consent).not.toBe(consent());
});

test("v4.1 (2): \"remove these accounts\": exactly those the consent names; refused, nothing removed, once they changed", async () => {
  const k = kit();
  const view = k.accounts.inventoryNow("work");
  // Changed before the removal runs: refused, nothing removed.
  await k.update("work", "acct-2", "narrower");
  const refused = await k.accounts.exclusive("work", (locked) => locked.removeAll(view.consent)).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(SourceAccountsRefusal);
  expect((refused as SourceAccountsRefusal).outcome).toEqual({ removed: [] });
  // Only the change's own removal (removed, added again): nothing of the refused one.
  expect(k.service.disconnects).toEqual(["work/acct-2"]);
  // As they are now: each removed through the plugin, then the record cleared.
  const now = k.accounts.inventoryNow("work");
  expect(await k.accounts.exclusive("work", (locked) => locked.removeAll(now.consent))).toEqual({ removed: [{ source: "vault", account: "acct-1" }, { source: "vault", account: "acct-2" }] });
  expect(k.service.accounts.get("work")).toEqual([]);
  expect(k.houses.tracks()).toEqual([]);
});

test("v4.1 (2): a partial removal says exactly what was removed, what failed, and what is left", async () => {
  const k = kit({ deadlineMs: 20 });
  const view = k.accounts.inventoryNow("work");
  // The second disconnect outlives its deadline.
  const held = gate();
  const real = k.service;
  Object.defineProperty(real, "disconnectHold", { get: () => (real.disconnects.length === 2 ? held.promise : undefined), set: () => {}, configurable: true });
  const refused = await k.accounts.exclusive("work", (locked) => locked.removeAll(view.consent)).catch((error: unknown) => error as SourceAccountsRefusal);
  expect(refused).toBeInstanceOf(SourceAccountsRefusal);
  expect((refused as SourceAccountsRefusal).message).toBe("removed vault acct-1; then Vault account acct-2 may or may not have been removed: Vault did not answer in time: account acct-2 may have been removed; look again (refresh)");
  expect((refused as SourceAccountsRefusal).outcome).toEqual({
    removed: [{ source: "vault", account: "acct-1" }],
    uncertain: [{ source: "vault", account: "acct-2", why: "Vault did not answer in time: account acct-2 may have been removed; look again (refresh)" }],
    left: { sources: [{ source: "vault", label: "Vault", plugin: "vault", accounts: [{ id: "acct-2", account: "Vault acct-2" }] }], unknown: [] },
  });
  held.release();
});

test("v4 (4): orphans are listed with a consent, pruned exactly on it; refused for a name the config has and on a read that can't tell", async () => {
  const k = kit();
  await k.connect("lab", { name: "acct-3", secret: SECRET });
  k.service.accounts.set("lab", ["acct-3"]);
  // A config read that can't tell (missing, blank): listed, nothing deleted.
  const [orphan] = k.accounts.orphansNow([]);
  expect(orphan).toEqual({ house: "lab", revision: INITIAL_REVISION, consent: expect.any(String), sources: [{ source: "vault", label: "Vault", plugin: "vault", accounts: [{ id: "acct-3", account: "Vault acct-3" }] }], unknown: [] });
  await expect(k.accounts.prune("lab", orphan!.consent, async () => ({ houses: [], conclusive: false }))).rejects.toThrow("household.yaml has no workspaces section now (missing or blank): Household won't prune on a read that can't tell; nothing was pruned");
  await expect(k.accounts.prune("lab", orphan!.consent, async () => { throw new Error("invalid YAML"); })).rejects.toThrow("household.yaml can't be read now: nothing was pruned");
  await expect(k.accounts.prune("lab", orphan!.consent, async () => ({ houses: ["lab"], conclusive: true }))).rejects.toThrow("workspace lab is in the config: remove its accounts one by one, or delete the workspace");
  // Pruned, recreated, a different acct-3 added and orphaned again: the first consent names the old one, refused.
  expect(await k.accounts.prune("lab", orphan!.consent, async () => ({ houses: ["work"], conclusive: true }))).toEqual({ removed: [{ source: "vault", account: "acct-3" }] });
  expect(k.service.kept.has("lab/acct-3")).toBe(false);
  k.accounts.createGuard("lab").beforeWrite();
  await k.connect("lab", { name: "acct-3", secret: "another" });
  k.accounts.deleteGuard("lab", k.rev("lab"), true).beforeWrite();
  await expect(k.accounts.prune("lab", orphan!.consent, async () => ({ houses: [], conclusive: true }))).rejects.toThrow("the accounts of lab changed since you looked");
  expect(k.service.kept.get("lab/acct-3")).toBe("another");
  // Off: listed as unknown, kept; the prune removes nothing of it, and says so.
  k.off();
  const [off] = k.accounts.orphansNow([]);
  expect(off!.unknown).toEqual([{ source: "vault", label: "Vault plugin", plugin: "vault", why: "not available: needs plugin Vault plugin (off)" }]);
  expect(await k.accounts.prune("lab", off!.consent, async () => ({ houses: [], conclusive: true }))).toEqual({ removed: [], left: { sources: [], unknown: off!.unknown } });
  expect(k.service.kept.get("lab/acct-3")).toBe("another");
});

test("a deleted account's key leaves the database's log: a checkpoint after each removal", async () => {
  const store = new SqliteStore(":memory:");
  try {
    let checkpoints = 0;
    const k = kit({ houses: store.sourceHouses, checkpoint: () => { checkpoints++; } });
    await k.remove("work", "acct-1");
    expect(checkpoints).toBe(1);
    await k.accounts.exclusive("work", async (locked) => { await locked.removeAll(locked.inventory().consent); });
    expect(checkpoints).toBe(2);
  } finally { store.close(); }
});

test("v4 (5): an add that outlives its deadline is told so (its signal), answered \"may have been added\", never compensated, and holds its workspace until it settles", async () => {
  const k = kit({ deadlineMs: 20 });
  const held = gate();
  k.service.hold = held.promise;
  const adding = k.connect("work", { name: "acct-3", secret: SECRET }).catch((error: Error) => error);
  await Bun.sleep(40);
  expect(((await adding) as Error).message).toBe("Vault did not answer in time: the account may have been added; look again (refresh) before trying again");
  // Told at its deadline: its signal fired while it still runs (a submit checks it right before it commits).
  expect(k.service.signals.map((signal) => signal.aborted)).toEqual([true]);
  // Past its deadline, still in the plugin: the workspace's next turn waits for it.
  let ran = false;
  const next = k.accounts.exclusive("work", async () => { ran = true; });
  await Bun.sleep(30);
  expect(ran).toBe(false);
  held.release();
  k.service.hold = undefined;
  await next;
  expect(ran).toBe(true);
  // What it made late stays (no compensating disconnect), its revision renewed and said in the log.
  expect(k.service.disconnects).toEqual([]);
  expect(k.service.accounts.get("work")).toContain("acct-3");
  expect(k.lines).toContain("credential source Vault: an account was added in workspace work after its deadline");
});

test("v4 (5): a late disconnect never lands on an account added again after it; a late add never follows an explicit removal (both wait for the first to settle)", async () => {
  const k = kit({ deadlineMs: 20 });
  await k.connect("work", { name: "acct-3", secret: SECRET });
  // The removal's disconnect outlives its deadline; the re-add asked meanwhile waits until it has settled.
  const held = gate();
  k.service.disconnectHold = held.promise;
  const removing = k.remove("work", "acct-3").catch((error: Error) => error);
  await Bun.sleep(40);
  expect(((await removing) as Error).message).toBe("Vault did not answer in time: account acct-3 may have been removed; look again (refresh)");
  const readding = k.connect("work", { name: "acct-3", secret: "again" });
  await Bun.sleep(20);
  expect(k.service.submitted.filter((each) => each.secret === "again")).toEqual([]);
  held.release();
  k.service.disconnectHold = undefined;
  await readding;
  expect(k.service.accounts.get("work")).toContain("acct-3");
  expect(k.service.kept.get("work/acct-3")).toBe("again");
  // The add outlives its deadline; a removal chosen meanwhile waits for it, then removes what it chose.
  const add = gate();
  k.service.hold = add.promise;
  const adding = k.connect("work", { name: "acct-4" }).catch((error: Error) => error);
  await Bun.sleep(40);
  await adding;
  const removing2 = k.remove("work", "acct-3").catch((error: Error) => error);
  await Bun.sleep(20);
  expect(k.service.disconnects).toEqual(["work/acct-3"]);
  add.release();
  k.service.hold = undefined;
  expect(await removing2).toBeUndefined();
  expect(k.service.disconnects).toEqual(["work/acct-3", "work/acct-3"]);
  expect(k.service.accounts.get("work")).toContain("acct-4");
});

test("v4 (5): a call that never settles holds its workspace until its plugin's activation finishes (its storage closed), then the turn goes on", async () => {
  const k = kit({ deadlineMs: 20 });
  k.service.hold = new Promise<void>(() => {});
  await k.connect("work", { name: "acct-3" }).catch(() => undefined);
  k.service.hold = undefined;
  let ran = false;
  const next = k.accounts.exclusive("work", async () => { ran = true; });
  await Bun.sleep(30);
  expect(ran).toBe(false);
  k.finish();
  await next;
  expect(ran).toBe(true);
  // Another workspace never waited.
  expect((await k.connect("play", { name: "acct-8" })).account).toBe("acct-8");
});

test("an add to a workspace the config doesn't have, or can't be read for, adds nothing and deletes nothing", async () => {
  let answer: "yes" | "no" | "throw" = "no";
  const k = kit({ houseExists: async () => { if (answer === "throw") throw new Error("invalid YAML"); return answer === "yes"; } });
  await expect(k.connect("work", { name: "acct-3" })).rejects.toThrow("no workspace work in the config: nothing was added");
  answer = "throw";
  await expect(k.connect("work", { name: "acct-3" })).rejects.toThrow("workspace work can't be confirmed in the config now (it can't be read): nothing was added");
  expect(k.service.submitted).toEqual([]);
  expect(k.service.disconnects).toEqual([]);
  expect(k.service.accounts.get("work")).toEqual(["acct-1", "acct-2"]);
});

test("the binding of a gateway rule: the workspace's revision, the plugin, the account's revision, the secret: any of them changed, another binding", async () => {
  const k = kit();
  const provider = { plugin: "vault", id: "vault" };
  const first = k.accounts.binding(provider, "work", "gh", "acct-1");
  expect(k.accounts.binding(provider, "work", "gh", "acct-1")).toBe(first);
  expect(k.accounts.binding(provider, "work", "gh2", "acct-1")).not.toBe(first);
  expect(k.accounts.binding(provider, "work", "gh", "acct-2")).not.toBe(first);
  // Another plugin's account of that id: none this Household settled, bound to nothing.
  expect(() => k.accounts.binding({ plugin: "other", id: "vault" }, "work", "gh", "acct-1")).toThrow("no record of account acct-1");
  // A sibling added, changed or removed: this one's binding as it was (M18).
  await k.connect("work", { name: "acct-4" });
  await k.update("work", "acct-2", "narrower");
  await k.remove("work", "acct-2");
  expect(k.accounts.binding(provider, "work", "gh", "acct-1")).toBe(first);
  // This one changed: another.
  await k.update("work", "acct-1", "narrower");
  const replaced = k.accounts.binding(provider, "work", "gh", "acct-1");
  expect(replaced).not.toBe(first);
  k.accounts.deleteGuard("work", k.rev("work"), true).beforeWrite();
  expect(k.accounts.binding(provider, "work", "gh", "acct-1")).not.toBe(replaced);
});

test("H10: a removal or a change carries the account as the owner chose it (its version): one changed since, or a workspace remade, removes nothing; a sibling's change never makes it another", async () => {
  const k = kit();
  await k.connect("work", { name: "acct-3", secret: SECRET });
  const chosen = k.version("work", "acct-3");
  const opened = k.rev("work");
  // A sibling added, changed, removed: still the account chosen.
  await k.connect("work", { name: "acct-5" });
  await k.update("work", "acct-1", "narrower");
  expect(k.version("work", "acct-3")).toBe(chosen);
  // Changed before the confirmation: refused, nothing removed, nothing changed again.
  await k.update("work", "acct-3", "narrower", opened, chosen);
  const replaced = await k.remove("work", "acct-3", [], opened, chosen).catch((error: unknown) => error);
  expect(replaced).toBeInstanceOf(StaleWorkspaceError);
  expect((replaced as Error).message).toBe("Vault account acct-3 changed since you looked (removed and added again, or Household restarted): nothing was removed; look again");
  await expect(k.update("work", "acct-3", "broader", opened, chosen)).rejects.toThrow("changed since you looked");
  // Its new incarnation, added without a secret field: the first one's secret is gone with it.
  expect(k.service.kept.has("work/acct-3")).toBe(false);
  const disconnectsBefore = k.service.disconnects.length;
  // The workspace remade (by hand, keeping its accounts) with an account of the same id: the old revision refuses it, and
  // the account's version taken before is another's.
  const now = k.version("work", "acct-3");
  k.accounts.deleteGuard("work", k.rev("work"), true).beforeWrite();
  await expect(k.remove("work", "acct-3", [], opened, now)).rejects.toThrow(StaleWorkspaceError);
  await expect(k.remove("work", "acct-3", [], k.rev("work"), now)).rejects.toThrow("changed since you looked");
  expect(k.service.disconnects.length).toBe(disconnectsBefore);
  // As listed now: removed.
  await k.remove("work", "acct-3");
  expect(k.service.accounts.get("work")).not.toContain("acct-3");
});

test("H12: the source's mutation revision is replaced before the plugin is called: a record that can't be written refuses the call, and a consent taken before an uncertain add names nothing any more", async () => {
  const store = new MemorySourceHouseStore();
  let fail = false;
  const track = store.track.bind(store);
  store.track = (...args) => { if (fail) throw new Error("disk full"); return track(...args); };
  const k = kit({ houses: store, deadlineMs: 20 });
  await k.connect("work", { name: "acct-6", secret: SECRET });
  const before = k.accounts.inventoryNow("work").consent;
  // An add, a change and a removal, the record not writable: refused before the plugin is called; the consent stands.
  fail = true;
  await expect(k.connect("work", { name: "acct-7", secret: "another" })).rejects.toThrow("Household's records of Vault accounts can't be written now; nothing was added");
  await expect(k.remove("work", "acct-2")).rejects.toThrow("Household's records of Vault accounts can't be written now; nothing was removed");
  expect(k.service.submitted).toHaveLength(1);
  expect(k.service.disconnects).toEqual([]);
  expect(k.accounts.inventoryNow("work").consent).toBe(before);
  // Writable again, a removal uncertain (past its deadline, its result unknown): the consent taken before it names nothing.
  fail = false;
  const held = gate();
  k.service.disconnectHold = held.promise;
  await expect(k.remove("work", "acct-1")).rejects.toThrow("Vault did not answer in time: account acct-1 may have been removed");
  expect(k.accounts.inventoryNow("work").consent).not.toBe(before);
  held.release();
  k.service.disconnectHold = undefined;
  await expect(k.accounts.exclusive("work", (locked) => locked.removeAll(before))).rejects.toThrow("changed since you looked");
  expect(k.service.disconnects).toEqual(["work/acct-1"]);
});

test("M12: what a call gives after its activation finished is no one's: nothing is written or said of it, and a later operation's consent stays", async () => {
  const k = kit({ deadlineMs: 20 });
  const held = gate();
  k.service.hold = held.promise;
  await k.connect("work", { name: "acct-3" }).catch(() => undefined);
  k.finish();
  await k.accounts.exclusive("work", async () => undefined);
  k.service.hold = undefined;
  await k.connect("work", { name: "acct-4" });
  const consent = k.accounts.inventoryNow("work").consent;
  const lines = k.lines.length;
  held.release();
  await Bun.sleep(10);
  expect(k.lines.slice(lines)).toEqual([]);
  // The fixture's own late write still lands in its data (its contract broken): the consent moves with the list only.
  expect(k.accounts.inventoryNow("work").consent).not.toBe(consent);
  k.service.accounts.set("work", (k.service.accounts.get("work") ?? []).filter((id) => id !== "acct-3"));
  expect(k.accounts.inventoryNow("work").consent).toBe(consent);
});

test("Opus 1: a creation or deletion whose edit was not written takes its revision back (unless something replaced it since)", () => {
  const k = kit();
  const start = k.rev("work");
  const deleting = k.accounts.deleteGuard("work", start, true);
  deleting.beforeWrite();
  expect(k.rev("work")).not.toBe(start);
  deleting.notWritten();
  expect(k.rev("work")).toBe(start);
  const creating = k.accounts.createGuard("lab");
  creating.beforeWrite();
  creating.notWritten();
  expect(k.rev("lab")).toBe(INITIAL_REVISION);
  expect(creating.revision()).toBeUndefined();
  // Replaced since: left as it is.
  const again = k.accounts.deleteGuard("work", start, true);
  again.beforeWrite();
  k.accounts.createGuard("work").beforeWrite();
  const now = k.rev("work");
  again.notWritten();
  expect(k.rev("work")).toBe(now);
});

test("Opus 3, 4: kept on deletion, accounts without a record get one (so they are orphans); removing one of two accounts leaves the record", async () => {
  const k = kit();
  await k.connect("lab", { name: "acct-3" });
  k.service.accounts.set("lab", ["acct-3", "acct-4"]);
  await k.remove("lab", "acct-3");
  expect(k.houses.tracks().map((row) => row.house)).toEqual(["lab"]);
  // "work" has accounts the fixture made with no record: kept, they are recorded first.
  expect(k.houses.tracks().some((row) => row.house === "work")).toBe(false);
  await k.accounts.exclusive("work", async (locked) => { locked.keepRecords(locked.inventory()); });
  expect(k.houses.tracks().filter((row) => row.house === "work")).toEqual([{ owner: "vault", source: "vault", house: "work", createdAt: expect.any(Number), revision: expect.any(String) }]);
});

test("Opus 5, M14: a call holding a workspace's turn past its deadline is said with how to let it go; records that can't be read make orphans unavailable, never none", async () => {
  let now = 1_000_000;
  const k = kit({ deadlineMs: 20 });
  (k.accounts as unknown as { deps: { now: () => number } }).deps.now = () => now;
  const held = gate();
  k.service.hold = held.promise;
  await k.connect("work", { name: "acct-3" }).catch(() => undefined);
  expect(k.accounts.held()).toEqual([]);
  now += 3 * 60_000;
  expect(k.accounts.held()).toEqual(["workspace work: plugin vault's form flow's submit has not finished for 3 min, and holds its credential source changes: turn the plugin off and on (house plugin disable vault, then enable) to let them go"]);
  held.release();
  await k.accounts.exclusive("work", async () => undefined);
  expect(k.accounts.held()).toEqual([]);
  const broken = kit({ houses: { ...new MemorySourceHouseStore(), readable: () => false } as unknown as SourceHouseStore });
  expect(() => broken.accounts.orphansNow([])).toThrow("Household's records of credential sources' accounts can't be read now");
});

test("H13: what the owner chooses from (accounts with versions, consent, orphans) is read in the workspace's turn: never a change half-done; busy while one is under way, past a moment", async () => {
  const k = kit({ readWaitMs: 40, deadlineMs: 20 });
  await k.connect("work", { name: "acct-3", secret: SECRET });
  const held = gate();
  k.service.disconnectHold = held.promise;
  const changing = k.remove("work", "acct-3");
  await Bun.sleep(5);
  // During the change: no list, no consent, no orphan's consent: busy (the change goes on).
  for (const read of [() => k.accounts.summaries("work", []), () => k.accounts.inventory("work")]) await expect(read()).rejects.toThrow("Household is still changing the credential source accounts of workspace work: nothing was done; try again in a moment");
  // Past its deadline (uncertain): still busy, until it settles.
  await expect(changing).rejects.toThrow("may have been removed");
  await expect(k.accounts.summaries("work", [])).rejects.toThrow("still changing");
  held.release();
  k.service.disconnectHold = undefined;
  // Settled: the list and the consent as they are now, and what is chosen from them holds.
  const [listed] = await k.accounts.summaries("work", []);
  expect(listed!.accounts.map((each) => each.id)).not.toContain("acct-3");
  const version = listed!.accounts.find((each) => each.id === "acct-1")!.version;
  const view = await k.accounts.inventory("work");
  await k.remove("work", "acct-1", [], k.rev("work"), version);
  expect(view.consent).not.toBe(k.accounts.inventoryNow("work").consent);
  // Orphans likewise.
  await k.connect("lab", { name: "acct-8" });
  await k.connect("lab", { name: "acct-9" });
  const hold2 = gate();
  k.service.disconnectHold = hold2.promise;
  const changing2 = k.remove("lab", "acct-8").catch(() => undefined);
  await Bun.sleep(5);
  await expect(k.accounts.orphans(["work"])).rejects.toThrow("still changing the credential source accounts of workspace lab");
  hold2.release();
  k.service.disconnectHold = undefined;
  await changing2;
  expect((await k.accounts.orphans(["work"])).map((each) => each.house)).toEqual(["lab"]);
});

test("M13: a removal is read back once its call settled: an account gone though the call failed after counts as removed; one past its deadline is uncertain, never \"not removed\"", async () => {
  const k = kit({ deadlineMs: 20 });
  k.service.failAfterDisconnect = "work/acct-1";
  const view = k.accounts.inventoryNow("work");
  expect(await k.accounts.exclusive("work", (locked) => locked.removeAll(view.consent))).toEqual({ removed: [{ source: "vault", account: "acct-1" }, { source: "vault", account: "acct-2" }] });
  expect(k.lines).toContain("credential source Vault: account acct-1 of workspace work is gone, though its removal said it failed");
  // A direct removal likewise: gone, so removed (no error).
  k.service.failAfterDisconnect = "play/acct-9";
  await k.remove("play", "acct-9");
  expect(k.service.accounts.get("play")).toEqual([]);
});

test("an add never replaces: a plugin whose form replaced an account the workspace had is said, and degraded; an account whose settled revision can't be written is bound to nothing until it is added again", async () => {
  const store = new MemorySourceHouseStore();
  const k = kit({ houses: store });
  k.service.replaces = true;
  await expect(k.connect("work", { name: "acct-1", secret: "replacement" })).rejects.toThrow("Vault account acct-1 was there already, and plugin Vault plugin replaced it through its form: look again (refresh)");
  expect(k.troubles).toEqual(["its form replaced an account the workspace had"]);
  k.service.replaces = false;
  // Its settled revision not writable after its add: nothing is bound to it until it is settled.
  const bump = store.bumpAccount.bind(store);
  store.bumpAccount = (owner, source, house, account, pending) => { if (!pending) throw new Error("disk full"); return bump(owner, source, house, account, pending); };
  expect((await k.connect("work", { name: "acct-7" })).warning).toBe("Household could not record how the last change of account acct-7 ended: its secrets get nothing until it does; turn its plugin off and on to settle it, or remove the account (and the secrets that use it) and add it again");
  expect(() => k.accounts.binding({ plugin: "vault", id: "vault" }, "work", "gh", "acct-7")).toThrow("could not record how the last change");
  expect(k.accounts.binding({ plugin: "vault", id: "vault" }, "work", "gh", "acct-1")).toEqual(expect.any(String));
  // Said on its row, and in status.
  expect(k.accounts.summariesNow("work", [])[0]!.accounts.find((each) => each.id === "acct-7")!.trouble).toBe("Household could not record how the last change of account acct-7 ended: its secrets get nothing until it does; turn its plugin off and on to settle it, or remove the account (and the secrets that use it) and add it again");
  expect(k.accounts.unsettledLines()).toEqual(["workspace work: Vault: Household could not record how the last change of account acct-7 ended: its secrets get nothing until it does; turn its plugin off and on to settle it, or remove the account (and the secrets that use it) and add it again"]);
  store.bumpAccount = bump;
  // Removed and added again, its revision written: bound again.
  await k.update("work", "acct-7", "again");
  expect(k.accounts.binding({ plugin: "vault", id: "vault" }, "work", "gh", "acct-7")).toEqual(expect.any(String));
  expect(k.accounts.unsettledLines()).toEqual([]);
});

test("M27/M28: a settled refusal asks the same refresh a success does; the account's warning travels with any error; a settlement that can't be written is said on every path", async () => {
  const store = new MemorySourceHouseStore();
  const k = kit({ houses: store });
  // An add whose form replaced an account (refused once settled): its secrets refreshed as after a success.
  k.service.replaces = true;
  await expect(k.connect("work", { name: "acct-1", secret: "replacement" })).rejects.toThrow("replaced it through its form");
  expect(k.refreshes).toEqual(["work"]);
  // The same with its settlement not writable: the refusal carries the warning too.
  const bump = store.bumpAccount.bind(store);
  store.bumpAccount = (owner, source, house, account, pending) => { if (!pending) throw new Error("disk full"); return bump(owner, source, house, account, pending); };
  const both = await k.connect("work", { name: "acct-2", secret: "replacement" }).catch((error: Error) => error);
  expect((both as Error).message).toContain("replaced it through its form");
  expect((both as Error).message).toContain("Household could not record how the last change of account acct-2 ended");
  k.service.replaces = false;
  // A removal refused on time (the account still there): refreshed, and said unsettled when its record can't be written.
  k.service.failDisconnect = "work/acct-1";
  const refused = await k.remove("work", "acct-1").catch((error: Error) => error);
  expect((refused as Error).message).toContain("Household could not record how the last change of account acct-1 ended");
  expect(k.refreshes.length).toBeGreaterThanOrEqual(3);
  store.bumpAccount = bump;
  k.service.failDisconnect = undefined;
});

test("mb: only the wait for a workspace's turn is bounded: work that runs past it gives its own answer, never busy", async () => {
  const k = kit({ readWaitMs: 20 });
  expect(await k.accounts.exclusiveWithin("work", async () => { await new Promise((resolve) => setTimeout(resolve, 60)); return "done"; })).toBe("done");
  // A turn not reached in time: busy, and the work never runs.
  let ran = false;
  const held = gate();
  const holding = k.accounts.exclusive("work", () => held.promise);
  await expect(k.accounts.exclusiveWithin("work", async () => { ran = true; })).rejects.toThrow("still changing the credential source accounts of workspace work: nothing was done");
  held.release();
  await holding;
  expect(ran).toBe(false);
});

test("M21: an incarnation is bound only once its own settlement is written: never the store's first revision, never an earlier one's of the id; no version twice", async () => {
  const store = new MemorySourceHouseStore();
  const k = kit({ houses: store });
  const provider = { plugin: "vault", id: "vault" };
  // A new account no settlement was written for (its pending and settled writes both failing): unbound.
  const bump = store.bumpAccount.bind(store);
  let fail: "settled" | "all" | undefined = "all";
  store.bumpAccount = (owner, source, house, account, pending) => { if (fail === "all" || (fail === "settled" && !pending)) throw new Error("disk full"); return bump(owner, source, house, account, pending); };
  await k.connect("work", { name: "acct-5" });
  expect(store.accountRevision("vault", "vault", "work", "acct-5")).toBe(INITIAL_REVISION);
  expect(() => k.accounts.binding(provider, "work", "gh", "acct-5")).toThrow("no record of account acct-5");
  // A re-add of a settled account whose new settlement fails: never the first incarnation's settled revision.
  fail = undefined;
  const first = k.version("work", "acct-1");
  fail = "settled";
  await k.update("work", "acct-1", "narrower");
  const second = k.version("work", "acct-1");
  await k.update("work", "acct-1", "narrower still");
  const third = k.version("work", "acct-1");
  expect(new Set([first, second, third]).size).toBe(3);
  expect(() => k.accounts.binding(provider, "work", "gh", "acct-1")).toThrow("could not record how the last change");
  // An account gone behind Household's back (its settled row still there), then added again with nothing writable:
  // never the earlier incarnation's settled revision, never the store's first.
  fail = undefined;
  expect(k.accounts.binding(provider, "work", "gh", "acct-2")).toEqual(expect.any(String));
  k.service.accounts.set("work", k.service.accounts.get("work")!.filter((id) => id !== "acct-2"));
  fail = "all";
  await k.connect("work", { name: "acct-2" });
  expect(() => k.accounts.binding(provider, "work", "gh", "acct-2")).toThrow("no record of account acct-2");
  // A removal chosen from the first listing: refused (the account changed twice since).
  fail = undefined;
  const disconnects = k.service.disconnects.length;
  await expect(k.remove("work", "acct-1", [], k.rev("work"), first)).rejects.toThrow("changed since you looked");
  expect(k.service.disconnects.length).toBe(disconnects);
});

test("Ma/M26: an add or a removal past its deadline settles however it ends (a failure too) while its activation owns it; marks left by an earlier run settle at the next activation, and are said until then", async () => {
  const k = kit({ deadlineMs: 20 });
  const provider = { plugin: "vault", id: "vault" };
  // A late failed removal: the account still there, settled again (served).
  k.service.failDisconnect = "work/acct-1";
  const held = gate();
  k.service.disconnectHold = held.promise;
  await expect(k.remove("work", "acct-1")).rejects.toThrow("may have been removed");
  // Under way still (its call goes on): nothing served, and not trouble yet.
  expect(() => k.accounts.binding(provider, "work", "gh", "acct-1")).toThrow("a change of account acct-1 is under way");
  expect(k.accounts.unsettledLines()).toEqual([]);
  expect(k.accounts.summariesNow("work", [])[0]!.accounts.find((each) => each.id === "acct-1")!.trouble).toBeUndefined();
  held.release();
  k.service.disconnectHold = undefined;
  await k.accounts.exclusive("work", async () => undefined);
  expect(k.accounts.binding(provider, "work", "gh", "acct-1")).toEqual(expect.any(String));
  k.service.failDisconnect = undefined;
  // A late failed add: nothing named, nothing left pending.
  k.service.failSubmit = () => new Error("refused late");
  const add = gate();
  k.service.hold = add.promise;
  await expect(k.connect("work", { name: "acct-6" })).rejects.toThrow("did not answer in time");
  add.release();
  k.service.hold = undefined;
  await k.accounts.exclusive("work", async () => undefined);
  expect(k.houses.pendingAccounts()).toEqual([]);
  k.service.failSubmit = undefined;
  // A mark an earlier run left (a crash mid-removal): said, then settled as the plugin's list says at its activation.
  k.houses.bumpAccount("vault", "vault", "work", "acct-2", true);
  k.houses.bumpAccount("vault", "vault", "work", "gone-one", true);
  expect(k.accounts.unsettledLines()).toHaveLength(2);
  expect(k.accounts.summariesNow("work", [])[0]!.accounts.find((each) => each.id === "acct-2")!.trouble).toContain("could not record how the last change");
  k.accounts.reconcile("vault");
  expect(k.accounts.unsettledLines()).toEqual([]);
  expect(k.accounts.binding(provider, "work", "gh", "acct-2")).toEqual(expect.any(String));
  expect(k.houses.accountRevision("vault", "vault", "work", "gone-one")).toBe(INITIAL_REVISION);
});

test("M21/M26: an add that commits, then fails (in time, or after its deadline while its activation owns it): what appeared since its list before is settled; two unrecorded incarnations of an id never share a version", async () => {
  const store = new MemorySourceHouseStore();
  const k = kit({ deadlineMs: 20, houses: store });
  const provider = { plugin: "vault", id: "vault" };
  // Committed, then failed after its deadline: answered at once; once it fails, the account it added is settled (served).
  const held = gate();
  k.service.afterCommit = held.promise;
  k.service.failAfterCommit = new Error("the vault's answer was lost");
  await expect(k.connect("work", { name: "acct-6" })).rejects.toThrow("did not answer in time");
  expect(k.service.accounts.get("work")).toContain("acct-6");
  held.release();
  await k.accounts.exclusive("work", async () => undefined);
  expect(k.accounts.binding(provider, "work", "gh", "acct-6")).toEqual(expect.any(String));
  expect(k.refreshes).toContain("work");
  k.service.afterCommit = undefined;
  // Committed, then failed in time: settled all the same.
  await expect(k.connect("work", { name: "acct-7" })).rejects.toThrow("could not be added");
  expect(k.accounts.binding(provider, "work", "gh", "acct-7")).toEqual(expect.any(String));
  k.service.failAfterCommit = undefined;
  // An add whose records can't be written at all (unrecorded): its version, then a removal and an add again of the id,
  // unrecorded too, has another; a removal chosen from the first listing is refused, the second account kept.
  const bump = store.bumpAccount.bind(store);
  let failing = true;
  store.bumpAccount = (owner, source, house, account, pending) => { if (failing) throw new Error("disk full"); return bump(owner, source, house, account, pending); };
  await k.connect("work", { name: "acct-8" });
  const first = k.version("work", "acct-8");
  expect(k.accounts.unsettledLines(["work"])).toEqual(["workspace work: Vault: Household holds no record of account acct-8 (how its add ended was never recorded): its secrets get nothing; remove the account (and the secrets that use it) and add it again"]);
  failing = false;
  await k.remove("work", "acct-8");
  failing = true;
  await k.connect("work", { name: "acct-8" });
  expect(k.version("work", "acct-8")).not.toBe(first);
  failing = false;
  await expect(k.remove("work", "acct-8", [], k.rev("work"), first)).rejects.toThrow("changed since you looked");
  expect(k.service.accounts.get("work")).toContain("acct-8");
  store.bumpAccount = bump;
});

test("an id that appears while its add is under way is not trouble yet (no advice to remove it); an add whose records were written not at all warns with the advice for an unrecorded account", async () => {
  const store = new MemorySourceHouseStore();
  const k = kit({ houses: store });
  const provider = { plugin: "vault", id: "vault" };
  // Committed, its call still running: under way, not unrecorded.
  const held = gate();
  k.service.afterCommit = held.promise;
  const adding = k.connect("work", { name: "acct-6" });
  await waitFor(() => (k.service.accounts.get("work") ?? []).includes("acct-6"));
  expect(k.accounts.unsettledLines(["work"])).toEqual([]);
  expect(k.accounts.summariesNow("work", [])[0]!.accounts.find((each) => each.id === "acct-6")!.trouble).toBeUndefined();
  expect(() => k.accounts.binding(provider, "work", "gh", "acct-6")).toThrow("a change of account acct-6 is under way");
  held.release();
  k.service.afterCommit = undefined;
  await adding;
  expect(k.accounts.binding(provider, "work", "gh", "acct-6")).toEqual(expect.any(String));
  // Neither its pending nor its settled revision written: told as unrecorded (nothing for its activation to settle).
  const bump = store.bumpAccount.bind(store);
  store.bumpAccount = () => { throw new Error("disk full"); };
  expect((await k.connect("work", { name: "acct-7" })).warning).toBe("Household holds no record of account acct-7 (how its add ended was never recorded): its secrets get nothing; remove the account (and the secrets that use it) and add it again");
  store.bumpAccount = bump;
});

test("M21: records of ids its plugin no longer lists are forgotten before an add may commit; an add is refused when that can't be written", async () => {
  const store = new MemorySourceHouseStore();
  const k = kit({ houses: store });
  const provider = { plugin: "vault", id: "vault" };
  // acct-2 gone behind Household's back, its settled record still there; every later write of a revision failing.
  k.service.accounts.set("work", k.service.accounts.get("work")!.filter((id) => id !== "acct-2"));
  const bump = store.bumpAccount.bind(store);
  store.bumpAccount = () => { throw new Error("disk full"); };
  await k.connect("work", { name: "acct-2" });
  expect(store.accountRevision("vault", "vault", "work", "acct-2")).toBe(INITIAL_REVISION);
  expect(() => k.accounts.binding(provider, "work", "gh", "acct-2")).toThrow("no record of account acct-2");
  store.bumpAccount = bump;
  // A stale record that can't be forgotten: nothing added (the plugin never asked).
  k.service.accounts.set("work", k.service.accounts.get("work")!.filter((id) => id !== "acct-1"));
  const forget = store.forgetAccount.bind(store);
  store.forgetAccount = () => { throw new Error("disk full"); };
  const submitted = k.service.submitted.length;
  await expect(k.connect("work", { name: "acct-1" })).rejects.toThrow("Household's records of Vault accounts can't be written now; nothing was added");
  expect(k.service.submitted.length).toBe(submitted);
  store.forgetAccount = forget;
});

test("M29: an add is refused while secrets of the workspace still name an account of that source it no longer has; removed (or recreated), it goes through", async () => {
  let secrets = [{ name: "gh", value: "household-source:vault:acct-5" }, { name: "ok", value: "household-source:vault:acct-1" }, { name: "plain", value: "ghp_x" }];
  const k = kit({ secretsOf: async () => secrets });
  const submitted = k.service.submitted.length;
  await expect(k.connect("work", { name: "acct-5" })).rejects.toThrow("secret gh (account acct-5) of workspace work still names Vault account it no longer has: remove that secret first (its name is free then, to add it again from an account the workspace has), then add the Vault account: nothing was added");
  expect(k.service.submitted.length).toBe(submitted);
  secrets = secrets.filter((each) => each.name !== "gh");
  expect((await k.connect("work", { name: "acct-5" })).account).toBe("acct-5");
});

test("M23: core's replacement check holds on every path: no whole list before the add, no add; a late add that replaced is said and degraded", async () => {
  const k = kit({ deadlineMs: 20 });
  k.list(() => { throw new Error("no"); });
  await expect(k.connect("work", { name: "acct-5" })).rejects.toThrow("Vault's accounts in workspace work can't be read now (plugin Vault plugin could not list them): nothing was added");
  expect(k.service.submitted).toEqual([]);
  k.list(undefined);
  k.service.replaces = true;
  const held = gate();
  k.service.hold = held.promise;
  await expect(k.connect("work", { name: "acct-1", secret: "replacement" })).rejects.toThrow("did not answer in time");
  held.release();
  k.service.hold = undefined;
  await k.accounts.exclusive("work", async () => undefined);
  expect(k.troubles).toEqual(["its form replaced an account the workspace had"]);
  expect(k.lines.at(-1)).toBe("credential source Vault: plugin Vault plugin replaced account acct-1 of workspace work through its form, after its deadline");
});

test("Opus m1: records at this version but not of this Household's making (a development build's) are unreadable records, never a raw database error", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const db = (store as unknown as { db: { run(sql: string): void } }).db;
    db.run("DROP TABLE source_houses");
    db.run("CREATE TABLE source_houses (owner TEXT NOT NULL, source TEXT NOT NULL, house TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (owner, source, house))");
    expect(store.sourceHouses.readable()).toBe(false);
    const k = kit({ houses: store.sourceHouses });
    for (const read of [() => k.accounts.inventory("work"), () => k.accounts.orphans([])]) await expect(read()).rejects.toThrow("Household's records of credential sources' accounts can't be read now");
  } finally { store.close(); }
});
