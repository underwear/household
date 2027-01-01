import { expect, test } from "bun:test";
import { join } from "node:path";
import { SCOUT_ACCESS_MAX, scoutAccessKey, ScoutSecretAccess, secretBinding } from "../../src/app/scout-secret-access";
import { CAPABILITY_DRAFTS, noticeLines, OLD_SCOUTS_NOTICE_KEY, OldScouts, SCOUT_DRAFTS } from "../../src/app/old-scouts";
import { wireScouts } from "../../src/app/wiring/scouts";
import { KV_CATALOG } from "../../src/app/kv-catalog";
import type { Household } from "../../src/core/household";
import type { Secret } from "../../src/core/secrets";
import { scoutValueCommand } from "../../src/infra/scout-storage";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

const secret = (extra: Partial<Secret> = {}): Secret => ({ name: "github", value: "synthetic-github", hosts: [{ host: "api.github.com", port: 443 }, { host: "uploads.github.com", port: 443 }], header: "authorization", env: "GITHUB_TOKEN", ...extra });

test("a secret's binding is its hosts, header, variable and source: a new value keeps it; anything else is another binding", () => {
  const base = secretBinding(secret());
  expect(secretBinding(secret({ value: "rotated" }))).toBe(base);
  expect(secretBinding(secret({ hosts: [{ host: "uploads.github.com", port: 443 }, { host: "api.github.com", port: 443 }] }))).toBe(base); // order is not authority
  for (const other of [secret({ hosts: [{ host: "api.github.com", port: 443 }] }), secret({ header: "x-token" }), secret({ env: "OTHER" }), secret({ value: "household-source:vault:acct-1" }), secret({ value: "household-source:vault:acct-2" })]) expect(secretBinding(other)).not.toBe(base);
});

test("Scouts may use: kept in the database per workspace, bound to the secret as allowed; an unreadable record allows nothing", () => {
  const store = new SqliteStore(":memory:");
  const access = new ScoutSecretAccess(store, () => 42);
  expect(access.eligible("work", "github", secret())).toEqual({ ok: false, reason: "your human has not allowed scouts to use github (Secrets → Scouts may use)" });
  // Said to the owner (their own start): in their words, with the command that allows it (QA m4).
  expect(access.eligible("work", "github", secret(), true)).toEqual({ ok: false, reason: "scouts may not use github: allow it in Secrets → Scouts may use (house secret scouts work github on)" });
  access.set("work", secret(), true);
  expect(JSON.parse(store.get(scoutAccessKey("work"))!)).toEqual([{ name: "github", binding: secretBinding(secret()), at: 42 }]);
  expect(access.eligible("work", "github", secret({ value: "rotated" }))).toEqual({ ok: true });
  expect(access.eligible("home", "github", secret())).toMatchObject({ ok: false }); // another workspace's record
  expect(access.eligible("work", "github", secret({ header: "x-token" }))).toMatchObject({ ok: false });
  expect(access.eligible("work", "github", undefined)).toEqual({ ok: false, reason: "no workspace secret is named github" });
  // Rebound: void for good, even when changed back (amendment 6).
  expect(access.voidStale("work", [secret({ env: "OTHER" })])).toEqual(["github"]);
  expect(access.eligible("work", "github", secret())).toMatchObject({ ok: false });
  // Deleted, then made again exactly as it was: the same authority (kept while it is gone).
  access.set("work", secret(), true);
  expect(access.voidStale("work", [])).toEqual([]);
  expect(access.eligible("work", "github", secret({ value: "made-again" }))).toEqual({ ok: true });
  access.set("work", secret(), false);
  expect(store.get(scoutAccessKey("work"))).toBeUndefined();
  store.set(scoutAccessKey("work"), "{not json");
  expect(access.entries("work")).toEqual([]);
  access.forget("work");
  expect(store.get(scoutAccessKey("work"))).toBeUndefined();
  // Both keys are declared in the catalog (the bot deletion's test scans for keys nothing declares).
  expect(KV_CATALOG.some((entry) => scoutAccessKey("work").startsWith(entry.prefix))).toBe(true);
  expect(KV_CATALOG.some((entry) => OLD_SCOUTS_NOTICE_KEY.startsWith(entry.prefix))).toBe(true);
});

test("Scouts may use never loses an earlier opt-in: past its limit a new one is refused in words; an unreadable record refuses every edit and stays as it was", () => {
  const store = new SqliteStore(":memory:");
  const access = new ScoutSecretAccess(store, () => 1);
  const numbered = (n: number) => secret({ name: `demo${n}`, env: `DEMO${n}_TOKEN` });
  const many = Array.from({ length: SCOUT_ACCESS_MAX }, (_, i) => ({ name: `demo${i + 1}`, binding: secretBinding(numbered(i + 1)), at: 1 }));
  store.set(scoutAccessKey("work"), JSON.stringify(many));
  expect(access.entries("work")).toHaveLength(SCOUT_ACCESS_MAX);
  expect(() => access.set("work", numbered(SCOUT_ACCESS_MAX + 1), true)).toThrow(`Scouts may use ${SCOUT_ACCESS_MAX} secrets of workspace work already (those deleted since count): turn it off for one first`);
  expect(access.entries("work")).toHaveLength(SCOUT_ACCESS_MAX);
  // One already on stays editable at the limit (re-allowed, turned off), and then there is room again.
  access.set("work", numbered(1), true);
  access.set("work", numbered(2), false);
  access.set("work", numbered(SCOUT_ACCESS_MAX + 1), true);
  expect(access.entries("work")).toHaveLength(SCOUT_ACCESS_MAX);
  expect(access.allowed("work", numbered(1)) && access.allowed("work", numbered(SCOUT_ACCESS_MAX + 1)) && !access.allowed("work", numbered(2))).toBe(true);
  // An unreadable record: allows nothing, refuses every edit, and is never written over (nor voided away).
  for (const raw of ["{not json", JSON.stringify([...many, { name: "extra", binding: "0".repeat(64), at: 1 }]), JSON.stringify([{ name: "x" }])]) {
    store.set(scoutAccessKey("work"), raw);
    expect(access.allowed("work", numbered(1))).toBe(false);
    expect(() => access.set("work", numbered(1), true)).toThrow("What scouts may use in workspace work can't be read: nothing was changed, and the record is kept as it is");
    expect(() => access.set("work", numbered(1), false)).toThrow("can't be read");
    expect(access.voidStale("work", [secret({ name: "demo1", env: "OTHER" })])).toEqual([]);
    expect(store.get(scoutAccessKey("work"))).toBe(raw);
  }
});

const legacyHousehold = (legacy = true): Household => ({ daemon: {}, keys: [], houses: [{ name: "work", network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [] }, channels: [],
  secrets: [secret({ onlyForCapabilities: ["heroku-cli"] }), secret({ name: "plain" })],
  ...(legacy ? { legacyScouts: { scouts: [{ name: "prod-ops", routine: ["sibling"] }], capabilities: ["heroku-cli"], vmKeys: [{ capability: "heroku-cli", secret: "heroku" }], keys: [{ capability: "heroku-cli", secret: "heroku" }], defaultScout: false } } : {}) }] });

test("the old scouts' notice: only while something is left; logged once ever; dismissed for good, the list staying", () => {
  const store = new SqliteStore(":memory:");
  const old = new OldScouts({ store, skillFolders: () => new Map(), now: () => 7 });
  expect(old.view(legacyHousehold(false))).toEqual({ workspaces: [], vmKeys: [], hiddenSecrets: [], notice: null });
  const view = old.view(legacyHousehold());
  expect(view.notice!.lines).toEqual(noticeLines(view.workspaces, view.vmKeys, view.hiddenSecrets));
  expect(view.notice!.lines.join("\n")).toContain("What stopped working: named scouts, routine scouts, their own harness and size, instructions, repository clone, install scripts, capability keys and skills, drafts and Test install.");
  expect(view.notice!.lines.join("\n")).toContain("showing to bots or deleting a secret an old scout used asks you to confirm first, since v0.28 would pause that workspace until it is fixed");
  // Routines are said to come back whether or not a routine list is left.
  const none = noticeLines([{ workspace: "work", scouts: ["qa"], capabilities: [], counts: { scouts: 1, capabilities: 0, routineLists: 0, drafts: 0, skillsFolders: 0 } }], [], []).join("\n");
  expect(none).toContain("Routine scouts come back in a later release");
  expect(view.notice!.lines.join("\n")).toContain("work/heroku-cli → heroku");
  expect(view.notice!.lines.join("\n")).toContain("hidden from bots, and scouts may not use them until you allow it (Secrets → Scouts may use): work/github");
  expect(view.notice!.lines.join("\n")).toContain("Routine scouts come back in a later release");
  const lines: string[] = [];
  old.logOnce(view, (line) => lines.push(line));
  old.logOnce(old.view(legacyHousehold()), (line) => lines.push(line));
  expect(lines).toHaveLength(1);
  old.dismiss();
  expect(old.view(legacyHousehold()).notice).toBeNull();
  expect(old.view(legacyHousehold()).workspaces).toHaveLength(1);
  // Drafts or skills folders alone are old scouts too (KV-only, disk-only legacy).
  const kvOnly = new OldScouts({ store: new SqliteStore(":memory:"), skillFolders: () => new Map([["home", 2]]) });
  const store2 = (kvOnly as unknown as { deps: { store: SqliteStore } }).deps.store;
  store2.set(`${SCOUT_DRAFTS}gone`, JSON.stringify([{ pet: "x" }, { pet: "y" }]));
  store2.set(`${SCOUT_DRAFTS}houses`, JSON.stringify(["gone"]));
  expect(kvOnly.view(legacyHousehold(false)).workspaces.map((each) => [each.workspace, each.counts.drafts, each.counts.skillsFolders])).toEqual([["gone", 2, 0], ["home", 0, 2]]);
});

test("a deleted bot's legacy drafts go (narrowing, as their release did); entries that aren't drafts and others' drafts stay as they are", () => {
  const store = new SqliteStore(":memory:");
  const old = new OldScouts({ store, skillFolders: () => new Map() });
  store.set(`${SCOUT_DRAFTS}work`, JSON.stringify([{ id: "a", pet: "sibling" }, { id: "b", pet: "helper" }, "odd"]));
  store.set(`${CAPABILITY_DRAFTS}work`, JSON.stringify([{ id: "c", pet: "sibling" }]));
  store.set(`${SCOUT_DRAFTS}home`, "{unreadable");
  old.forgetBot(SCOUT_DRAFTS, "work", "sibling");
  old.forgetBot(CAPABILITY_DRAFTS, "work", "sibling");
  old.forgetBot(SCOUT_DRAFTS, "home", "sibling");
  expect(JSON.parse(store.get(`${SCOUT_DRAFTS}work`)!)).toEqual([{ id: "b", pet: "helper" }, "odd"]);
  expect(store.get(`${CAPABILITY_DRAFTS}work`)).toBeUndefined();
  expect(store.get(`${SCOUT_DRAFTS}home`)).toBe("{unreadable");
});

test("the wiring puts a value into the run's VM through its exec, on stdin: never in the command, a host file or the run's folder", async () => {
  const root = tempDir();
  const execs: { command: string[]; stdin?: string; timeout?: number }[] = [];
  const { scouts, scoutStorage } = wireScouts({
    deps: { paths: { stateDir: join(root, "state") }, records: { agentRecords: new SqliteStore(":memory:").agentRecords }, config: { load: async () => ({ daemon: {}, keys: [], houses: [] }) }, events: { info: () => {} }, revocations: {},
      pets: { exec: (_h: string, _p: string, timeout?: number) => async (command: string[], stdin?: string) => { execs.push({ command, stdin, timeout }); return { ok: true, output: "" }; } } } as never,
    allocations: () => [], paused: () => undefined, chat: {} as never, delivery: { send: () => {} } as never, homeAccess: {} as never, inboxes: {} as never, deletions: { has: () => false } as never, active: {} as never,
    enqueue: (job) => job(), launch: async () => {}, discardVm: () => {}, lastPlacement: () => undefined, applied: () => undefined, placed: () => [], unavailable: () => [],
    access: new ScoutSecretAccess(new SqliteStore(":memory:")), harness: () => ({ problem: "none" }),
  });
  const deps = (scouts as unknown as { deps: { secret(run: unknown, key: string, value: string): Promise<void> } }).deps;
  await deps.secret({ house: "work", id: "scout-abc" }, "passport_number", "X1234567Z");
  expect(execs).toEqual([{ command: scoutValueCommand("passport_number"), stdin: "X1234567Z", timeout: 10_000 }]);
  expect(JSON.stringify(execs[0]!.command)).not.toContain("X1234567Z");
  const { readdirSync, existsSync } = await import("node:fs");
  expect(existsSync(scoutStorage.runPath("work", "scout-abc"))).toBe(false);
  expect(readdirSync(join(root, "state"))).toEqual([]);
});

test("QA m4 (GPT minor): the wiring hands the owner's own start to the access check as the owner's, so it is refused in their words", () => {
  const asked: (boolean | undefined)[] = [];
  const { scouts } = wireScouts({
    deps: { paths: { stateDir: join(tempDir(), "state") }, records: { agentRecords: new SqliteStore(":memory:").agentRecords }, config: { load: async () => ({ daemon: {}, keys: [], houses: [] }) }, events: { info: () => {} }, revocations: {}, pets: {} } as never,
    allocations: () => [], paused: () => undefined, chat: {} as never, delivery: { send: () => {} } as never, homeAccess: {} as never, inboxes: {} as never, deletions: { has: () => false } as never, active: {} as never,
    enqueue: (job) => job(), launch: async () => {}, discardVm: () => {}, lastPlacement: () => undefined, applied: () => undefined, placed: () => [], unavailable: () => [],
    access: { eligible: (house: string, name: string, secret: Secret | undefined, owner?: boolean) => { asked.push(owner); return new ScoutSecretAccess(new SqliteStore(":memory:")).eligible(house, name, secret, owner); }, allowed: () => false } as never, harness: () => ({ problem: "none" }),
  });
  const deps = (scouts as unknown as { deps: { access: { eligible(house: string, name: string, secret: Secret | undefined, owner?: boolean): { ok: boolean; reason?: string } } } }).deps;
  expect(deps.access.eligible("work", "github", secret(), true)).toEqual({ ok: false, reason: "scouts may not use github: allow it in Secrets → Scouts may use (house secret scouts work github on)" });
  expect(deps.access.eligible("work", "github", secret())).toMatchObject({ reason: expect.stringContaining("your human") });
  expect(asked).toEqual([true, undefined]);
});
