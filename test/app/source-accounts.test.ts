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

function kit(options: { state?: PluginState; active?: boolean; noDisconnect?: boolean; houses?: SourceHouseStore; checkpoint?: () => void; houseExists?: (house: string) => Promise<boolean> } = {}) {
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
    run: (_what, fn) => fn(),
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
    ...(options.houseExists ? { houseExists: options.houseExists, confirmMs: { reads: [0, 1, 1], base: 5, max: 20 } } : {}),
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

test("at most a few accounts of one source are being added at once", async () => {
  const k = kit();
  let release!: () => void;
  k.service.hold = new Promise<void>((resolve) => { release = resolve; });
  const started = Array.from({ length: SOURCE_FLOWS_MAX }, (_, n) => k.accounts.connect("vault", "work", { fields: { name: `acct-${10 + n}` } }));
  await expect(k.accounts.connect("vault", "work", { fields: { name: "acct-20" } })).rejects.toThrow("Too many Vault accounts being added at once; try again in a moment");
  release();
  expect((await Promise.all(started)).map((each) => each.account)).toEqual(["acct-10", "acct-11", "acct-12", "acct-13"]);
  // Over: another may be added.
  expect((await k.accounts.connect("vault", "work", { fields: { name: "acct-20" } })).account).toBe("acct-20");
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

test("a removed workspace's accounts, its plugin on: deleted through it at the reload that finds it gone; a workspace made again under its name starts with none", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses });
    await k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } });
    expect(store.sourceHouses.list()).toEqual([{ source: "vault", house: "work", pending: false, createdAt: expect.any(Number) }]);
    // Still there: nothing happens.
    k.accounts.noteConfig(["work", "play"]);
    await k.accounts.follow();
    expect(k.service.kept.get("work/acct-3")).toBe(SECRET);
    // Gone: every account it had there deleted through the plugin (its secret with it), the record with them.
    k.accounts.noteConfig(["play"]);
    await k.accounts.follow();
    expect(k.service.accounts.get("work")).toEqual([]);
    expect(k.service.kept.has("work/acct-3")).toBe(false);
    expect(store.sourceHouses.list()).toEqual([]);
    expect(k.lines).toContain("credential source Vault: the accounts of removed workspace work were deleted");
    // Made again: none of the earlier one's.
    k.accounts.noteConfig(["work", "play"]);
    await k.accounts.follow();
    expect(k.accounts.summaries("work", [])[0]!.accounts).toEqual([]);
    expect((await k.accounts.connect("vault", "work", { fields: { name: "acct-4" } })).account).toBe("acct-4");
  } finally { store.close(); }
});

test("a removed workspace's accounts, its plugin off: kept to delete, never shown, added to or used for a workspace made again under its name, deleted as it is next turned on (before it counts as on)", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses });
    await k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } });
    k.off();
    k.accounts.noteConfig(["play"]);
    await k.accounts.follow();
    expect(store.sourceHouses.list()).toEqual([{ source: "vault", house: "work", pending: true, createdAt: expect.any(Number) }]);
    expect(k.service.kept.get("work/acct-3")).toBe(SECRET);
    // Made again while it is off, then it runs again but its sources are not registered yet: hidden all the same.
    k.accounts.noteConfig(["work", "play"]);
    await k.accounts.follow();
    expect(store.sourceHouses.list()[0]!.pending).toBe(true);
    k.on();
    expect(k.accounts.hidden("vault", "work")).toBe(true);
    expect(k.accounts.summaries("work", [])[0]!.accounts).toEqual([]);
    expect(() => k.accounts.check("vault", "work", "acct-3")).toThrow("no Vault account acct-3 in workspace work");
    expect(k.accounts.secretSource("work", "household-source:vault:acct-3")).toMatchObject({ unavailable: "not available: Vault has no account acct-3 in this workspace" });
    await expect(k.accounts.connect("vault", "work", { fields: { name: "acct-5" } })).rejects.toThrow("Vault still has to delete the accounts of an earlier workspace named work");
    await expect(k.accounts.remove("vault", "work", "acct-3", [])).rejects.toThrow("no Vault account acct-3 in workspace work");
    // Another workspace is not hidden.
    expect(k.accounts.summaries("play", [])[0]!.accounts.map((each) => each.id)).toEqual(["acct-9"]);
    // Its sources registering: the earlier workspace's accounts deleted first.
    await k.accounts.registered("vault");
    expect(k.service.kept.has("work/acct-3")).toBe(false);
    expect(k.service.accounts.get("work")).toEqual([]);
    expect(store.sourceHouses.list()).toEqual([]);
    expect(k.accounts.hidden("vault", "work")).toBe(false);
    expect((await k.accounts.connect("vault", "work", { fields: { name: "acct-5" } })).account).toBe("acct-5");
  } finally { store.close(); }
});

test("a removed workspace's accounts that can't be deleted stay hidden and are tried again at the next reload; records that can't be read hide every workspace", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses, noDisconnect: true });
    store.sourceHouses.seen("vault", "work", 1);
    k.accounts.noteConfig(["play"]);
    await k.accounts.follow();
    expect(store.sourceHouses.list()[0]!.pending).toBe(true);
    expect(k.lines.at(-1)).toBe("credential source Vault: the accounts of removed workspace work could not be deleted (plugin Vault plugin can't remove its accounts): tried again at the next reload; a workspace of that name never sees them meanwhile");
    expect(k.accounts.hidden("vault", "work")).toBe(true);
    const broken = kit({ houses: { readable: () => false, list: () => [], seen: () => {}, markPending: () => {}, delete: () => {} } });
    expect(broken.accounts.hidden("vault", "play")).toBe(true);
    expect(broken.accounts.summaries("play", [])[0]!.accounts).toEqual([]);
  } finally { store.close(); }
});

test("gone is decided only from the config as written or read: an account added since a read began is judged at the next look; marking deletes at once while the plugin runs; an add whose record can't be written keeps nothing", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses });
    // A read begins; then a workspace is made and an account added to it: not gone by that read.
    const mark = k.accounts.readMark();
    await k.accounts.connect("vault", "fresh", { fields: { name: "acct-7" } });
    k.accounts.noteConfig(["work", "play"], mark);
    expect(store.sourceHouses.list()).toEqual([{ source: "vault", house: "fresh", pending: false, createdAt: expect.any(Number) }]);
    // A read that began after it: gone, marked, and its accounts deleted at once (no reload needed).
    k.accounts.noteConfig(["work", "play"], k.accounts.readMark());
    await k.accounts.follow();
    expect(k.service.accounts.get("fresh")).toEqual([]);
    expect(store.sourceHouses.list()).toEqual([]);
    // A record of an earlier run whose time is in the future (a clock moved back since): no read lets it off.
    store.sourceHouses.seen("vault", "later", Date.now() + 365 * 24 * 3600_000);
    k.service.accounts.set("later", ["acct-6"]);
    k.accounts.noteConfig(["work", "play"], k.accounts.readMark());
    await k.accounts.follow();
    expect(k.service.accounts.get("later")).toEqual([]);
    expect(store.sourceHouses.list()).toEqual([]);
    // The config being written (no read time): authoritative.
    store.sourceHouses.seen("vault", "play", 5000);
    k.accounts.noteConfig(["work"]);
    await k.accounts.follow();
    expect(k.service.accounts.get("play")).toEqual([]);
    // An add whose record can't be written: refused before the plugin keeps anything.
    const broken = kit({ houses: { readable: () => true, list: () => [], seen: () => { throw new Error("disk full"); }, markPending: () => {}, delete: () => {} } });
    await expect(broken.accounts.connect("vault", "work", { fields: { name: "acct-8", secret: SECRET } })).rejects.toThrow("Household's records of Vault accounts can't be written now; nothing was added");
    expect(broken.service.submitted).toEqual([]);
  } finally { store.close(); }
});

test("a deleted account's key leaves the database's log: a checkpoint after each removal", async () => {
  const store = new SqliteStore(":memory:");
  try {
    let checkpoints = 0;
    const k = kit({ houses: store.sourceHouses, checkpoint: () => { checkpoints++; } });
    await k.accounts.remove("vault", "work", "acct-1", []);
    expect(checkpoints).toBe(1);
    store.sourceHouses.seen("vault", "play", 1);
    k.accounts.noteConfig(["work"]);
    await k.accounts.follow();
    expect(checkpoints).toBe(2);
  } finally { store.close(); }
});

test("an account added while its workspace is removed is never kept: let go at once, its add failing in words", async () => {
  const store = new SqliteStore(":memory:");
  try {
    let there = true;
    const k = kit({ houses: store.sourceHouses, houseExists: async () => there });
    let release!: () => void;
    k.service.hold = new Promise<void>((resolve) => { release = resolve; });
    const adding = k.accounts.connect("vault", "lab", { fields: { name: "acct-3", secret: SECRET } });
    await Promise.resolve();
    // The workspace leaves the config while the plugin keeps the account.
    there = false;
    k.accounts.noteConfig(["work", "play"]);
    release();
    await expect(adding).rejects.toThrow("workspace lab was removed while the Vault account was being added: nothing was kept");
    await k.accounts.follow();
    expect(k.service.accounts.get("lab")).toEqual([]);
    expect(k.service.kept.has("lab/acct-3")).toBe(false);
    expect(store.sourceHouses.list()).toEqual([]);
  } finally { store.close(); }
});

test("deletions run one after another: a registration's waits for a follow under way, and never deletes the same account twice", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const k = kit({ houses: store.sourceHouses });
    store.sourceHouses.seen("vault", "gone", 1);
    store.sourceHouses.markPending("vault", "gone");
    k.service.accounts.set("gone", ["acct-5"]);
    let release!: () => void;
    k.service.disconnectHold = new Promise<void>((resolve) => { release = resolve; });
    const following = k.accounts.follow();
    await Promise.resolve();
    const registering = k.accounts.registered("vault");
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([following, registering]);
    expect(k.service.disconnects).toEqual(["gone/acct-5"]);
    expect(store.sourceHouses.list()).toEqual([]);
  } finally { store.close(); }
});

test("a config that can't be read as an account is added decides nothing: no account is let go (the new one kept and checked again, the others untouched) until a read confirms; then kept, or let go if the workspace is gone", async () => {
  for (const after of ["there", "gone"] as const) {
    const store = new SqliteStore(":memory:");
    try {
      // The workspace has two accounts already; the config can't be read when the third is added.
      let reading: "fails" | "there" | "gone" = "fails";
      const k = kit({ houses: store.sourceHouses, houseExists: async () => { if (reading === "fails") throw new Error("invalid YAML"); return reading === "there"; } });
      store.sourceHouses.seen("vault", "work", 1);
      await expect(k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } })).rejects.toThrow("Household couldn't confirm that workspace work is still in its config (it can't be read now): Vault account acct-3 is kept and checked again, and deleted only if the workspace turns out to be gone. Fix the config, then add the secret with --account acct-3");
      // A replacement of an existing one, the same: kept.
      await expect(k.accounts.connect("vault", "work", { fields: { name: "acct-1", secret: SECRET } })).rejects.toThrow("couldn't confirm");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(k.service.disconnects).toEqual([]);
      expect(k.service.accounts.get("work")).toEqual(["acct-1", "acct-2", "acct-3"]);
      expect(store.sourceHouses.list()).toEqual([{ source: "vault", house: "work", pending: false, createdAt: 1 }]);
      // The read comes back.
      reading = after;
      await new Promise((resolve) => setTimeout(resolve, 60));
      await k.accounts.follow();
      if (after === "there") {
        expect(k.service.disconnects).toEqual([]);
        expect(k.service.accounts.get("work")).toEqual(["acct-1", "acct-2", "acct-3"]);
        expect(k.lines).toContain("credential source vault: workspace work is in the config: account acct-3 is kept");
      } else {
        // Confirmed gone: the new account let go, then the workspace's others with it.
        expect(k.service.disconnects).toContain("work/acct-3");
        expect(k.service.accounts.get("work")).toEqual([]);
        expect(store.sourceHouses.list()).toEqual([]);
      }
      k.accounts.stop();
    } finally { store.close(); }
  }
});

test("records that can't be read as an account is added decide nothing either: nothing is let go", async () => {
  let readable = true;
  const rows: { source: string; house: string; pending: boolean; createdAt: number }[] = [];
  const store = { readable: () => readable, list: () => rows, seen: (source: string, house: string, at: number) => { if (!rows.some((row) => row.house === house)) rows.push({ source, house, pending: false, createdAt: at }); }, markPending: () => {}, delete: () => {} };
  const k = kit({ houses: store, houseExists: async () => { readable = false; return true; } });
  await expect(k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } })).rejects.toThrow("couldn't confirm");
  expect(k.service.disconnects).toEqual([]);
  expect(k.service.accounts.get("work")).toEqual(["acct-1", "acct-2", "acct-3"]);
  k.accounts.stop();
});

test("a locked read that fails once is tried again before anything is decided: the add goes through when the next one reads", async () => {
  const store = new SqliteStore(":memory:");
  try {
    let reads = 0;
    const k = kit({ houses: store.sourceHouses, houseExists: async () => { reads++; if (reads === 1) throw new Error("being saved"); return true; } });
    expect(await k.accounts.connect("vault", "work", { fields: { name: "acct-3", secret: SECRET } })).toEqual({ account: "acct-3", label: "Vault acct-3" });
    expect(reads).toBe(2);
    expect(k.service.disconnects).toEqual([]);
    k.accounts.stop();
  } finally { store.close(); }
});
