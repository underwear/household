import { expect, test } from "bun:test";
import { SOURCE_FLOWS_MAX, SourceAccounts, sourceUnavailable } from "../../src/app/source-accounts";
import type { SourceProvider } from "../../src/app/source-values";
import { HouseholdError } from "../../src/core/errors";
import type { CredentialSourceContribution, DescribedCredentialSource, PluginContext, PluginLib, PluginState } from "../../src/core/plugin";
import { VAULT_HOSTS, vaultPlugin, VaultService } from "../plugins/fixture-source";
import type { SourceHouseStore } from "../../src/infra/source-house-store";
import { SqliteStore } from "../../src/infra/sqlite-store";

/*
 * Core's frame around the accounts of plugins' credential sources (G2, app/source-accounts.ts), over the Vault fixture's
 * own code: an account added by the source's form (its fields checked, its secret field redacted from the moment it
 * arrives and never echoed), listed with only the form's non-secret fields, removed only through the plugin (refused
 * while a secret names it or its plugin is off); a secret from a source names an account of that same workspace.
 */

const SECRET = "-----BEGIN TEST KEY-----\nAAAABBBBCCCCDDDDEEEEFFFF0123456789\n-----END TEST KEY-----";

function kit(options: { state?: PluginState; active?: boolean; noDisconnect?: boolean; houses?: SourceHouseStore; checkpoint?: () => void; houseExists?: (house: string) => Promise<boolean>; deadlineMs?: number } = {}) {
  const service = new VaultService();
  service.noDisconnect = options.noDisconnect ?? false;
  const plugin = vaultPlugin(service);
  const described = plugin.describe!({} as PluginLib).credentialSources![0] as DescribedCredentialSource;
  const contribution = (plugin.activate!({} as PluginContext) as { credentialSources: CredentialSourceContribution[] }).credentialSources[0]!;
  const marks = new Map<string, string>();
  const released: string[] = [];
  const troubles: string[] = [];
  const lines: string[] = [];
  let on = options.active ?? true;
  let state: PluginState = options.state ?? "active";
  const provider = (): SourceProvider => ({
    plugin: "vault", pluginLabel: "Vault plugin", id: "vault", label: on ? described.label : "Vault plugin", hosts: VAULT_HOSTS, state, active: on,
    ...(on ? { described, contribution, generation: 1 } : {}),
    // A call within its deadline, as the host's: a promise that outlives it is refused (it may go on underneath).
    run: <T>(_what: string, fn: () => T, ms?: number): T => {
      const result = fn();
      if (!ms || !(result instanceof Promise)) return result;
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([result, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new HouseholdError("did not finish in time")), ms); })]).finally(() => clearTimeout(timer)) as T;
    },
  });
  const accounts = new SourceAccounts({
    sources: () => [provider()],
    mark: (_plugin, slot, value) => { marks.set(slot, value); },
    unmark: (_plugin, slot) => { released.push(slot); },
    trouble: (_plugin, reason) => { troubles.push(reason); },
    // What the daemon's redactor does with the marks: every value marked now taken out.
    redact: (text) => [...marks.values()].reduce((out, value) => out.split(value).join("[redacted]"), text),
    log: (line) => lines.push(line),
    ...(options.houses ? { houses: options.houses } : {}),
    ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
    ...(options.houseExists ? { houseExists: options.houseExists } : {}),
    ...(options.deadlineMs ? { deadlineMs: options.deadlineMs, lateMs: 1000 } : {}),
  });
  return { service, accounts, marks, released, troubles, lines, off: (how: PluginState = "disabled") => { on = false; state = how; }, on: () => { on = true; state = "active"; } };
}

test("an account added by a source's form: its fields checked by key, its secret field redacted before the plugin has it and handed over once, never echoed", async () => {
  const k = kit();
  // A field the form has not, or of the wrong type: refused by key, never with what was given.
  for (const fields of [{ name: "acct-3", other: SECRET }, { name: 7, secret: SECRET }]) {
    const refused = await k.accounts.connect("vault", "work", { flow: "form", fields }).catch((error: unknown) => error as Error);
    expect(refused).toBeInstanceOf(HouseholdError);
    expect((refused as Error).message).toStartWith("Check the Vault form: ");
    expect((refused as Error).message).not.toContain(SECRET);
  }
  expect(k.service.submitted).toEqual([]);
  const made = await k.accounts.connect("vault", "work", { flow: "form", fields: { name: "acct-3", secret: SECRET } });
  expect(made).toEqual({ account: "acct-3", label: "Vault acct-3" });
  // Handed over once, marked in a slot of its own while the flow ran, then let go (redacted an hour more by the host).
  expect(k.service.submitted).toEqual([{ name: "acct-3", secret: SECRET }]);
  expect([...k.marks.entries()]).toEqual([[expect.stringMatching(/^connect\/source\/vault\/[A-Za-z0-9_-]+\/secret$/), SECRET]]);
  expect(k.released).toEqual([...k.marks.keys()]);
  expect(k.lines).toEqual(["credential source Vault: an account was added in workspace work"]);
  // Listed, with the secrets that name it; a form's secret field never shown back, whatever the plugin's view says.
  k.service.view = () => ({ fields: { name: "shown", secret: SECRET, unknown: "dropped" }, trouble: `no token: ${SECRET}` });
  const [summary] = k.accounts.summaries("work", [{ name: "gh", value: "household-source:vault:acct-3" }, { name: "mine", value: "ghp_literal-token" }]);
  expect(summary!.flows).toEqual([{ kind: "form", label: "Add a vault account", fields: [{ key: "name", label: "Account", type: "string", maxLength: 40 }, { key: "secret", label: "Its secret", type: "string", secret: true, multiline: true }] }]);
  expect(summary!.accounts.find((each) => each.id === "acct-3")).toEqual({ id: "acct-3", account: "Vault acct-3", fields: { name: "shown" }, trouble: "no token: [redacted]", secrets: ["gh"] });
  expect(JSON.stringify(summary)).not.toContain(SECRET.slice(30, 60));
  // A form the source has not: refused.
  await expect(k.accounts.connect("vault", "work", { flow: "oauth", fields: {} })).rejects.toThrow("Vault's accounts are added with its form");
});

test("a plugin's refusal of a form is shown in its own words with the form's secret taken out; anything else in fixed words", async () => {
  const k = kit();
  k.service.failSubmit = (fields) => new HouseholdError(`the vault refused ${String(fields.secret)}`);
  await expect(k.accounts.connect("vault", "work", { fields: { name: "acct-4", secret: SECRET } })).rejects.toThrow("the vault refused [redacted]");
  k.service.failSubmit = () => new Error(`internal: ${SECRET}`);
  await expect(k.accounts.connect("vault", "work", { fields: { name: "acct-4", secret: SECRET } })).rejects.toThrow(/^The Vault account could not be added$/);
  // A result core can't take: refused, the plugin degraded.
  k.service.failSubmit = undefined;
  await expect(k.accounts.connect("vault", "work", { fields: { name: "no good id!", secret: SECRET } })).rejects.toThrow("Vault's account was refused: plugin Vault plugin's it gave a connection without a usable id");
  expect(k.troubles).toEqual(["its account's result was refused: it gave a connection without a usable id"]);
});

test("at most a few accounts of one source are being added at once (across workspaces: within one, adds run one after another)", async () => {
  const k = kit();
  let release!: () => void;
  k.service.hold = new Promise<void>((resolve) => { release = resolve; });
  const started = Array.from({ length: SOURCE_FLOWS_MAX }, (_, n) => k.accounts.connect("vault", `w${n}`, { fields: { name: `acct-${10 + n}` } }));
  await Bun.sleep(5);
  await expect(k.accounts.connect("vault", "w9", { fields: { name: "acct-20" } })).rejects.toThrow("Too many Vault accounts being added at once; try again in a moment");
  release();
  k.service.hold = undefined;
  expect((await Promise.all(started)).map((each) => each.account)).toEqual(["acct-10", "acct-11", "acct-12", "acct-13"]);
  // Over: another may be added.
  expect((await k.accounts.connect("vault", "w9", { fields: { name: "acct-20" } })).account).toBe("acct-20");
});

test("removing an account: through the plugin (what it kept deleted), refused while a secret names it, while its plugin is off, or for one the workspace hasn't", async () => {
  const k = kit();
  await k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } });
  expect(k.service.kept.get("work/acct-3")).toBe(SECRET);
  await expect(k.accounts.remove("vault", "work", "acct-3", ["gh"])).rejects.toThrow("Vault account acct-3 is used by secret gh: remove it first, or add it again from another account");
  await expect(k.accounts.remove("vault", "play", "acct-3", [])).rejects.toThrow("no Vault account acct-3 in workspace play");
  k.off();
  await expect(k.accounts.remove("vault", "work", "acct-3", [])).rejects.toThrow("Vault plugin can't be used now: not available: needs plugin Vault plugin (off)");
  expect(k.service.kept.get("work/acct-3")).toBe(SECRET);
  k.on();
  await k.accounts.remove("vault", "work", "acct-3", []);
  expect(k.service.kept.has("work/acct-3")).toBe(false);
  expect(k.service.accounts.get("work")).toEqual(["acct-1", "acct-2"]);
  expect(k.lines.at(-1)).toBe("credential source Vault: account acct-3 was removed from workspace work");
  // A plugin without disconnect: its accounts stay, and the owner is told why.
  const old = kit({ noDisconnect: true });
  await expect(old.accounts.remove("vault", "work", "acct-1", [])).rejects.toThrow("plugin Vault plugin can't remove its accounts");
  expect(old.service.accounts.get("work")).toEqual(["acct-1", "acct-2"]);
});

test("a secret from a source names an account of that same workspace, while its plugin is on", async () => {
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
  expect(k.accounts.summaries("work", [])).toEqual([{ id: "vault", label: "Vault plugin", plugin: "vault", pluginLabel: "Vault plugin", hosts: VAULT_HOSTS, unavailable: "not available: needs plugin Vault plugin (off)", flows: [], accounts: [] }]);
  expect(sourceUnavailable(undefined, "x")).toBe("not available: no plugin installed provides x");
});

test("nothing a config read says deletes an account: only an account's removal, a workspace's deletion through Household, or an orphans' prune", () => {
  const k = kit();
  for (const name of ["noteConfig", "readMark", "recheckLater", "confirmHouse"]) expect((k.accounts as unknown as Record<string, unknown>)[name]).toBeUndefined();
});

test("a workspace deleted through Household, its plugin on: its accounts deleted in that turn; one made again under its name starts with none, and its new accounts stay", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses });
    await k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } });
    await k.accounts.exclusive("work", (locked) => locked.deleteWorkspace());
    expect(k.service.accounts.get("work")).toEqual([]);
    expect(k.service.kept.has("work/acct-3")).toBe(false);
    expect(store.sourceHouses.list()).toEqual([]);
    expect(k.lines).toContain("credential source Vault: the accounts of deleted workspace work were deleted");
    // Made again: none of the earlier one's; a new one stays through a later delete-free reload.
    expect(k.accounts.summaries("work", [])[0]!.accounts).toEqual([]);
    expect((await k.accounts.connect("vault", "work", { fields: { name: "acct-4" } })).account).toBe("acct-4");
    await k.accounts.follow();
    expect(k.service.accounts.get("work")).toEqual(["acct-4"]);
  } finally { store.close(); }
});

test("a workspace deleted through Household, its plugin off: queued, hidden, and the name gets no new account until the queue is done, before the plugin next counts as on", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses });
    await k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } });
    k.off();
    await k.accounts.exclusive("work", (locked) => locked.deleteWorkspace());
    expect(store.sourceHouses.list()).toEqual([{ source: "vault", house: "work", pending: true, createdAt: expect.any(Number) }]);
    expect(k.service.kept.get("work/acct-3")).toBe(SECRET);
    // On again, its sources not registered yet: hidden, and no account may be added to the name.
    k.on();
    expect(k.accounts.hidden("vault", "work")).toBe(true);
    expect(k.accounts.summaries("work", [])[0]!.accounts).toEqual([]);
    expect(k.accounts.secretSource("work", "household-source:vault:acct-3")).toMatchObject({ unavailable: "not available: Vault has no account acct-3 in this workspace" });
    await expect(k.accounts.connect("vault", "work", { fields: { name: "acct-5" } })).rejects.toThrow("Vault still has to delete the accounts of an earlier workspace named work");
    expect(k.accounts.summaries("play", [])[0]!.accounts.map((each) => each.id)).toEqual(["acct-9"]);
    // Registered: the queue done first; then the name is free.
    await k.accounts.registered("vault");
    expect(k.service.accounts.get("work")).toEqual([]);
    expect(store.sourceHouses.list()).toEqual([]);
    expect((await k.accounts.connect("vault", "work", { fields: { name: "acct-5" } })).account).toBe("acct-5");
  } finally { store.close(); }
});

test("a deletion that fails stays queued and hidden, tried again at a reload; records that can't be read hide every workspace", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses, noDisconnect: true });
    store.sourceHouses.seen("vault", "work", 1);
    await k.accounts.exclusive("work", (locked) => locked.deleteWorkspace());
    expect(store.sourceHouses.list()[0]!.pending).toBe(true);
    expect(k.lines.at(-1)).toBe("credential source Vault: the accounts of deleted workspace work could not be deleted (plugin Vault plugin can't remove its accounts): tried again at the next reload; a workspace of that name gets none of them, and no new one of Vault, meanwhile");
    expect(k.accounts.hidden("vault", "work")).toBe(true);
    const broken = kit({ houses: { readable: () => false, list: () => [], seen: () => {}, markPending: () => {}, delete: () => {} } });
    expect(broken.accounts.hidden("vault", "play")).toBe(true);
    expect(broken.accounts.summaries("play", [])[0]!.accounts).toEqual([]);
  } finally { store.close(); }
});

test("orphans: accounts of a workspace that left the config by hand are kept, listed, and deleted only when pruned; a workspace the config has can't be pruned", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses });
    await k.accounts.connect("vault", "lab", { fields: { name: "acct-3", secret: SECRET } });
    // An empty config (blank, missing, truncated): nothing deleted; listed as orphans.
    expect(k.accounts.orphans([])).toEqual([{ source: "vault", label: "Vault", house: "lab", accounts: ["acct-3"] }]);
    await k.accounts.follow();
    expect(k.service.accounts.get("lab")).toEqual(["acct-3"]);
    await expect(k.accounts.prune("lab", ["lab"])).rejects.toThrow("workspace lab is in the config: remove its accounts one by one, or delete the workspace");
    expect(await k.accounts.prune("lab", ["work"])).toBe(1);
    expect(k.service.accounts.get("lab")).toEqual([]);
    expect(k.accounts.orphans(["work"])).toEqual([]);
  } finally { store.close(); }
});

test("a deleted account's key leaves the database's log: a checkpoint after each removal", async () => {
  const store = new SqliteStore(":memory:");
  try {
    let checkpoints = 0;
    const k = kit({ houses: store.sourceHouses, checkpoint: () => { checkpoints++; } });
    await k.accounts.remove("vault", "work", "acct-1", []);
    expect(checkpoints).toBe(1);
    await k.accounts.exclusive("work", (locked) => locked.deleteWorkspace());
    expect(checkpoints).toBe(2);
  } finally { store.close(); }
});

test("a workspace's deletion and an add run one after another, in either order: an add under way lands before the deletion (and goes with it); an add asked after the deletion began refuses", async () => {
  const store = new SqliteStore(":memory:");
  try {
    let there = true;
    const k = kit({ houses: store.sourceHouses, houseExists: async () => there });
    // The add first, held in the plugin; the deletion waits for it, then deletes what it made.
    let release!: () => void;
    k.service.hold = new Promise<void>((resolve) => { release = resolve; });
    const adding = k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } });
    await Bun.sleep(5);
    const deleting = k.accounts.exclusive("work", async (locked) => { there = false; await locked.deleteWorkspace(); });
    release();
    k.service.hold = undefined;
    expect((await adding).account).toBe("acct-3");
    await deleting;
    expect(k.service.accounts.get("work")).toEqual([]);
    // The deletion first, its disconnect held; an add asked meanwhile waits, then refuses (the workspace is gone).
    there = true;
    await k.accounts.connect("vault", "work", { fields: { name: "acct-4" } });
    let let_go!: () => void;
    k.service.disconnectHold = new Promise<void>((resolve) => { let_go = resolve; });
    const deleting2 = k.accounts.exclusive("work", async (locked) => { there = false; await locked.deleteWorkspace(); });
    await Bun.sleep(5);
    const late = k.accounts.connect("vault", "work", { fields: { name: "acct-5" } }).catch((error: Error) => error);
    let_go();
    k.service.disconnectHold = undefined;
    await deleting2;
    expect(((await late) as Error).message).toMatch(/workspace work was deleted meanwhile|no workspace work in the config/);
    expect(k.service.accounts.get("work")).toEqual([]);
    expect(k.service.submitted.map((each) => each.name)).not.toContain("acct-5");
  } finally { store.close(); }
});

test("a workspace's deletion and an account's removal run one after another, in either order", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses });
    store.sourceHouses.seen("vault", "work", 1);
    // The removal first (its disconnect held), then the deletion: the deletion deletes what is left.
    let let_go!: () => void;
    k.service.disconnectHold = new Promise<void>((resolve) => { let_go = resolve; });
    const removing = k.accounts.remove("vault", "work", "acct-1", []);
    await Bun.sleep(5);
    const deleting = k.accounts.exclusive("work", (locked) => locked.deleteWorkspace());
    let_go();
    k.service.disconnectHold = undefined;
    await removing;
    await deleting;
    expect(k.service.disconnects).toEqual(["work/acct-1", "work/acct-2"]);
    // The deletion first, then a removal asked meanwhile: refused (the workspace is gone).
    k.service.accounts.set("play", ["acct-9"]);
    store.sourceHouses.seen("vault", "play", 1);
    k.service.disconnectHold = new Promise<void>((resolve) => { let_go = resolve; });
    const deleting2 = k.accounts.exclusive("play", (locked) => locked.deleteWorkspace());
    await Bun.sleep(5);
    const late = k.accounts.remove("vault", "play", "acct-9", []).catch((error: Error) => error);
    let_go();
    k.service.disconnectHold = undefined;
    await deleting2;
    expect(((await late) as Error).message).toMatch(/workspace play was deleted meanwhile|no Vault account acct-9 in workspace play/);
    expect(k.service.disconnects.filter((each) => each === "play/acct-9")).toHaveLength(1);
  } finally { store.close(); }
});

test("an add that outlives its deadline holds its workspace until it settles; what it made late is let go, and never lands on a workspace made again under the name", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses, deadlineMs: 20 });
    let release!: () => void;
    k.service.hold = new Promise<void>((resolve) => { release = resolve; });
    const adding = k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } }).catch((error: Error) => error);
    await Bun.sleep(40);
    // Past its deadline, still in the plugin: the workspace's deletion waits for it.
    let deleted = false;
    const deleting = k.accounts.exclusive("work", async (locked) => { await locked.deleteWorkspace(); deleted = true; });
    await Bun.sleep(20);
    expect(deleted).toBe(false);
    release();
    k.service.hold = undefined;
    expect(((await adding) as Error).message).toBe("did not finish in time");
    await deleting;
    // What it made late was let go (the owner was told it failed), and the deletion found nothing more.
    expect(k.service.disconnects).toContain("work/acct-3");
    expect(k.service.accounts.get("work")).toEqual([]);
    // Made again: a new account stays.
    expect((await k.accounts.connect("vault", "work", { fields: { name: "acct-4" } })).account).toBe("acct-4");
    expect(k.service.accounts.get("work")).toEqual(["acct-4"]);
  } finally { store.close(); }
});

test("an add to a workspace the config doesn't have, or can't be read for, adds nothing and deletes nothing", async () => {
  const store = new SqliteStore(":memory:");
  try {
    let answer: "yes" | "no" | "throw" = "no";
    const k = kit({ houses: store.sourceHouses, houseExists: async () => { if (answer === "throw") throw new Error("invalid YAML"); return answer === "yes"; } });
    await expect(k.accounts.connect("vault", "work", { fields: { name: "acct-3" } })).rejects.toThrow("no workspace work in the config: nothing was added");
    answer = "throw";
    await expect(k.accounts.connect("vault", "work", { fields: { name: "acct-3" } })).rejects.toThrow("workspace work can't be confirmed in the config now (it can't be read): nothing was added");
    expect(k.service.submitted).toEqual([]);
    expect(k.service.disconnects).toEqual([]);
    expect(k.service.accounts.get("work")).toEqual(["acct-1", "acct-2"]);
  } finally { store.close(); }
});

test("work asked for a workspace before its deletion and run after it is bound to the instance it was asked for: refused, never applied to what the name is now", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses });
    store.sourceHouses.seen("vault", "work", 1);
    // An add holds the workspace; a deletion, then a removal, are asked behind it.
    let release!: () => void;
    k.service.hold = new Promise<void>((resolve) => { release = resolve; });
    const adding = k.accounts.connect("vault", "work", { fields: { name: "acct-3" } });
    await Bun.sleep(5);
    const deleting = k.accounts.exclusive("work", (locked) => locked.deleteWorkspace());
    const removing = k.accounts.remove("vault", "work", "acct-1", []).catch((error: Error) => error);
    release();
    k.service.hold = undefined;
    await adding;
    await deleting;
    expect(((await removing) as Error).message).toBe("workspace work was deleted meanwhile: nothing was done");
  } finally { store.close(); }
});

test("an add that outlives its deadline: what it made late is let go before its refusal is answered", async () => {
  const k = kit({ deadlineMs: 20 });
  let release!: () => void;
  k.service.hold = new Promise<void>((resolve) => { release = resolve; });
  const adding = k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } }).catch((error: Error) => error);
  await Bun.sleep(40);
  release();
  k.service.hold = undefined;
  expect(((await adding) as Error).message).toBe("did not finish in time");
  expect(k.service.disconnects).toEqual(["work/acct-3"]);
  expect(k.service.accounts.get("work")).toEqual(["acct-1", "acct-2"]);
});
