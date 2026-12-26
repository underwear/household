import { expect, test } from "bun:test";
import { ConnectorBindings, connectorRecordLines, UNREADABLE_CONNECTORS_KEY, type ConfiguredHouse } from "../../src/app/connector-host";
import { connectorRecordFindings } from "../../src/app/doctor";
import { MailConnectors } from "../../src/app/mail-connectors";
import { LEGACY_CONNECTOR_ADOPTION, LEGACY_CONNECTOR_LISTS, LEGACY_CONNECTOR_REVISIONS } from "../../src/app/connectors";
import { CONNECTOR_MARK, failClosedBinding, legacyConnectorKey } from "../../src/core/connector-lists";
import type { ConnectorBindingStore } from "../../src/infra/connector-binding-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { V021_ENTRIES } from "./connector-list-fixtures";

/*
 * Household's records of who uses each connection, and start-time re-adoption (p4-design.md §3.2, §7.2, §7.3), over a
 * real database: its incarnations, its key-value store, its `connector_bindings`.
 */

const LISTS = { shapes: LEGACY_CONNECTOR_LISTS, adopted: LEGACY_CONNECTOR_ADOPTION, revisions: LEGACY_CONNECTOR_REVISIONS };
const KINDS = [...LEGACY_CONNECTOR_LISTS.keys()];
/** Workspace work: bots sibling and chair configured (chair never placed: no incarnation), and sideworker helper of sibling. */
const HOUSES: ConfiguredHouse[] = [{ name: "work", pets: [{ name: "sibling" }, { name: "chair" }, { name: "helper", sideworker: { parent: "sibling" } }] }];

/** A database whose bots have the incarnations a reload would have given them: sibling placed; chair never was. */
function setup() {
  const store = new SqliteStore(":memory:");
  const sibling = store.incarnations.ensure("work", "sibling", "bot")!.id;
  const fresh = () => new ConnectorBindings(store.connectorBindings, {
    current: (house, name) => store.incarnations.current(house, name)?.id,
    dormant: (house, name) => store.incarnations.dormant(house, name)?.id,
    ensure: (house, name) => store.incarnations.ensure(house, name, "bot")?.id,
  }, { legacy: { kv: store, lists: LISTS } });
  const bindings = fresh();
  /** A start: re-adoption by a new service over the same records (what a daemon's first reload does). */
  const start = (houses: readonly ConfiguredHouse[] = HOUSES) => { const service = fresh(); return { service, report: service.adopt(store, LISTS, houses) }; };
  const list = (kind: string) => JSON.parse(store.get(legacyConnectorKey(kind)) ?? "null") as Record<string, unknown>[] | null;
  const put = (kind: string, entries: Record<string, unknown>[]) => store.set(legacyConnectorKey(kind), JSON.stringify(entries));
  const row = (kind: string, id: string) => store.connectorBindings.get(kind, "work", id);
  return { store, sibling, bindings, start, list, put, row };
}

/** v0.21's entry of `kind`, as an older Household wrote it: bots and access its own. */
const v021 = (kind: string, extra: Record<string, unknown> = {}) => {
  const { pets: _pets, writePolicy: _policy, allowWrite: _write, sendPolicy: _send, allowManage: _manage, ...entry } = V021_ENTRIES[kind]!;
  return { ...entry, house: "work", ...(kind === "mail" ? { sendPolicy: "disabled", allowManage: false } : {}), ...extra };
};
/** The same entry fail-closed with the mark, every other field as it was. */
const closed = (kind: string, entry: Record<string, unknown>) => ({ ...entry, ...failClosedBinding(LEGACY_CONNECTOR_LISTS.get(kind)!) });

test("the first start takes every list in (§7.2): bots stamped with their incarnations, each kind's policy as it resolved it; every entry fail-closed with the mark, every other field byte-equal", () => {
  const s = setup();
  const lists: Record<string, Record<string, unknown>[]> = {
    google: [v021("google", { pets: ["sibling"], writable: ["gmail"] }), v021("google", { id: "g2", pets: ["chair", "ghost"], writePolicy: "approval" })],
    microsoft: [v021("microsoft", { pets: ["sibling"], writable: true })],
    slack: [v021("slack", { pets: ["sibling"], allowWrite: true, writePolicy: "approval" }), v021("slack", { id: "s2", pets: ["sibling"], allowWrite: false, writePolicy: "auto" })],
    mail: [v021("mail", { pets: ["sibling"], sendPolicy: "approval", allowManage: true })],
    whatsapp: [v021("whatsapp", { pets: ["sibling"], writePolicy: "auto" })],
  };
  for (const [kind, entries] of Object.entries(lists)) s.put(kind, entries);
  // WhatsApp's own tables: its pairing's keys, untouched.
  s.store.whatsapp.authSet("a-1", [["creds", "{\"k\":1}"]]);
  const before = s.store.whatsapp.authOrphans([]);
  expect(s.bindings.usable()).toBe(false); // nothing taken in yet: fail-closed
  expect(s.bindings.bots("google", "work", "g1")).toEqual([]);
  const report = s.bindings.adopt(s.store, LISTS, HOUSES);
  expect(s.bindings.usable()).toBe(true);
  expect(report.adopted.map(({ provider, connection }) => `${provider}/${connection}`).sort()).toEqual(["google/g1", "google/g2", "mail/e1", "microsoft/m1", "slack/s1", "slack/s2", "whatsapp/w1"]);
  const chair = s.store.incarnations.current("work", "chair")!.id; // a configured bot with none: made now (`ensure`)
  expect(s.row("google", "g1")).toMatchObject({ pets: [{ name: "sibling", incarnation: s.sibling }], writePolicy: "auto", account: "me@example.org", accountId: "s-1" });
  // ghost: not in the config, no incarnation: dropped.
  expect(s.row("google", "g2")).toMatchObject({ pets: [{ name: "chair", incarnation: chair }], writePolicy: "approval" });
  expect(s.row("microsoft", "m1")).toMatchObject({ writePolicy: "auto", accountId: "s-2" });
  expect(s.row("slack", "s1")).toMatchObject({ writePolicy: "approval", account: "Team · me", accountId: "T1:U1" });
  // allowWrite false: read only, whatever its writePolicy said (never wider).
  expect(s.row("slack", "s2")!.writePolicy).toBe("disabled");
  expect(s.row("mail", "e1")).toMatchObject({ writePolicy: "approval", fields: { sendPolicy: "approval", allowManage: true } });
  expect(s.row("whatsapp", "w1")).toMatchObject({ writePolicy: "auto", accountId: "15550001111@s.whatsapp.net" });
  for (const [kind, entries] of Object.entries(lists)) expect([kind, s.list(kind)]).toEqual([kind, entries.map((entry) => closed(kind, entry))]);
  // Tokens byte-equal.
  expect(s.store.get(legacyConnectorKey("google"))).toContain('"accessToken":"at-1","refreshToken":"rt-1"');
  expect(s.store.whatsapp.authOrphans([])).toEqual(before);
  expect(s.store.whatsapp.authGet("a-1", "creds")).toBe("{\"k\":1}");
  // The bots each connection is used by now: each at its live incarnation.
  expect(s.bindings.bots("google", "work", "g1")).toEqual(["sibling"]);
  expect(s.bindings.policy("slack", "work", "s2")).toBe("disabled");
});

test("idempotent: the next start finds every entry fail-closed with the mark and changes nothing (the records hold)", () => {
  const s = setup();
  s.put("google", [v021("google", { pets: ["sibling"], writePolicy: "approval" })]);
  s.bindings.adopt(s.store, LISTS, HOUSES);
  const list = s.store.get(legacyConnectorKey("google")), rows = s.store.connectorBindings.list();
  const { report } = s.start();
  expect(report).toEqual({ adopted: [], removed: [], unreadable: [], left: [] });
  expect([s.store.get(legacyConnectorKey("google")), s.store.connectorBindings.list()]).toEqual([list, rows]);
  // And adopting twice in one run takes nothing in twice.
  expect(s.bindings.adopt(s.store, LISTS, HOUSES)).toEqual({ adopted: [{ provider: "google", house: "work", connection: "g1", account: "me@example.org" }], removed: [], unreadable: [], left: [] });
});

test("re-adoption (§7.3): an untouched entry keeps the records' binding; any other binding fields are the owner's latest choice, taken in and closed again; a connection gone loses its binding; a new one gets one", () => {
  const s = setup();
  s.put("google", [v021("google", { pets: ["sibling"], writePolicy: "auto" }), v021("google", { id: "g2", pets: ["sibling"], writePolicy: "auto" }), v021("google", { id: "g3", pets: ["sibling"] })]);
  s.put("slack", [v021("slack", { pets: ["sibling"], allowWrite: true, writePolicy: "auto" })]);
  s.bindings.adopt(s.store, LISTS, HOUSES);
  // Meanwhile in Household 0.21: g1 untouched (its token refreshed, needsReconnect set); g2 narrowed to none, Ask me
  // first; g3 disconnected; g4 connected; Slack's access edited to read only (allowWrite false) with chair.
  const [g1, g2] = s.list("google")!;
  s.put("google", [{ ...g1, accessToken: "at-new", needsReconnect: true }, { ...g2, pets: [], writePolicy: "approval" }, v021("google", { id: "g4", pets: ["chair"], writePolicy: "disabled" })]);
  const [slack] = s.list("slack")!;
  s.put("slack", [{ ...slack, pets: ["chair"], allowWrite: false }]);
  const g1Before = s.row("google", "g1");
  const { service, report } = s.start();
  expect(report.adopted.map(({ provider, connection }) => `${provider}/${connection}`).sort()).toEqual(["google/g2", "google/g4", "slack/s1"]);
  expect(report.removed).toEqual([{ provider: "google", house: "work", connection: "g3" }]);
  expect(s.row("google", "g1")).toEqual(g1Before);
  expect(s.row("google", "g2")).toMatchObject({ pets: [], writePolicy: "approval" });
  expect(s.row("google", "g3")).toBeUndefined();
  expect(s.row("google", "g4")).toMatchObject({ pets: [{ name: "chair" }], writePolicy: "disabled" });
  expect(s.row("slack", "s1")).toMatchObject({ pets: [{ name: "chair" }], writePolicy: "disabled" });
  // Closed again; only the binding fields changed (the token refreshed there stays).
  expect(s.list("google")!.map((entry) => [entry.id, entry.pets, entry.writePolicy, entry.accessToken])).toEqual([["g1", [CONNECTOR_MARK], "disabled", "at-new"], ["g2", [CONNECTOR_MARK], "disabled", "at-1"], ["g4", [CONNECTOR_MARK], "disabled", "at-1"]]);
  expect(service.bots("google", "work", "g1")).toEqual(["sibling"]);
});

test("the fail-closed shape without the mark is a choice too (no bots, read only); only the binding fields are compared: tokens, needsReconnect and folders change freely", () => {
  const s = setup();
  s.put("google", [v021("google", { pets: ["sibling"], writePolicy: "auto" })]);
  s.put("mail", [v021("mail", { pets: ["sibling"], sendPolicy: "auto", allowManage: true })]);
  s.bindings.adopt(s.store, LISTS, HOUSES);
  expect(s.row("mail", "e1")!.fields).toEqual({ sendPolicy: "auto", allowManage: true, revision: "r1" });
  const [mail] = s.list("mail")!;
  s.put("mail", [{ ...mail, draftsFolder: "Entwürfe", trashFolder: "Papierkorb" }]);
  const [google] = s.list("google")!;
  s.put("google", [{ ...google, pets: [], accessToken: "at-2", needsReconnect: true }]);
  const mailBefore = s.row("mail", "e1");
  const { report } = s.start();
  expect(report.adopted.map(({ provider }) => provider)).toEqual(["google"]);
  expect(s.row("google", "g1")).toMatchObject({ pets: [], writePolicy: "disabled" });
  expect(s.row("mail", "e1")).toEqual(mailBefore);
  expect(s.list("mail")![0]).toMatchObject({ draftsFolder: "Entwürfe" });
});

test("Email: a save in Household 0.21 renews its revision, so one that left the fail-closed values as they showed (a server edit) is a choice too: no bots, read only (a false one only narrows)", () => {
  const s = setup();
  s.put("mail", [v021("mail", { pets: ["sibling"], sendPolicy: "auto", allowManage: true })]);
  s.bindings.adopt(s.store, LISTS, HOUSES);
  const [mail] = s.list("mail")!;
  // Saved in 0.21 with its IMAP server changed, its bots and access as the form showed them (the mark, everything off).
  s.put("mail", [{ ...mail, imap: { ...(mail!.imap as object), host: "imap2.example.org" }, revision: "r2" }]);
  const { report } = s.start();
  expect(report.adopted.map(({ connection }) => connection)).toEqual(["e1"]);
  expect(s.row("mail", "e1")).toMatchObject({ pets: [], writePolicy: "disabled", fields: { sendPolicy: "disabled", allowManage: false, revision: "r2" } });
  // Untouched since: the next start changes nothing.
  expect(s.start().report.adopted).toEqual([]);
});

test("Email's writePolicy is a binding field when present: one an older Household set on a marked entry is a choice, taken in", () => {
  const s = setup();
  s.put("mail", [v021("mail", { pets: ["sibling"], sendPolicy: "approval" })]);
  s.bindings.adopt(s.store, LISTS, HOUSES);
  const [mail] = s.list("mail")!;
  expect(Object.hasOwn(mail!, "writePolicy")).toBe(false);
  s.put("mail", [{ ...mail, writePolicy: "approval" }]);
  const { report } = s.start();
  expect(report.adopted.map(({ connection }) => connection)).toEqual(["e1"]);
  expect(s.row("mail", "e1")).toMatchObject({ pets: [], writePolicy: "approval" });
  expect(s.list("mail")![0]!.writePolicy).toBe("disabled");
});

test("a bot deleted and made again in Household 0.21: its entry untouched (0.21's forgetBot finds no real name in the mark), the records hold its old incarnation, so the new bot is refused", () => {
  const s = setup();
  s.put("google", [v021("google", { pets: ["sibling"], writePolicy: "auto" })]);
  s.bindings.adopt(s.store, LISTS, HOUSES);
  // 0.21 deletes sibling (retired) and makes it again (a new incarnation); its forgetBot filters the list's names.
  s.store.incarnations.retire(s.sibling);
  const again = s.store.incarnations.ensure("work", "sibling", "bot")!.id;
  expect(again).not.toBe(s.sibling);
  const [entry] = s.list("google")!;
  s.put("google", [{ ...entry, pets: (entry!.pets as string[]).filter((name) => name !== "sibling") }]);
  const { service, report } = s.start();
  expect(report.adopted).toEqual([]);
  expect(s.row("google", "g1")!.pets).toEqual([{ name: "sibling", incarnation: s.sibling }]);
  expect(service.bots("google", "work", "g1")).toEqual([]);
});

test("a list that can't be read changes nothing (nothing deleted, kept verbatim aside, doctor says so); a missing list drops its kind's bindings only when there are any", () => {
  const s = setup();
  s.put("google", [v021("google", { pets: ["sibling"], writePolicy: "auto" })]);
  s.put("slack", [v021("slack", { pets: ["sibling"] })]);
  s.bindings.adopt(s.store, LISTS, HOUSES);
  const readable = s.store.get(legacyConnectorKey("google"))!;
  for (const broken of ["{not json", JSON.stringify({ id: "g1" }), JSON.stringify([{ house: "work" }]), JSON.stringify(["x"])]) {
    s.store.set(legacyConnectorKey("google"), broken);
    const { service, report } = s.start();
    expect(report.unreadable.map(({ provider }) => provider)).toEqual(["google"]);
    expect(s.row("google", "g1")).toBeDefined();
    expect(s.store.get(legacyConnectorKey("google"))).toBe(broken);
    expect(JSON.parse(s.store.get(UNREADABLE_CONNECTORS_KEY)!).google).toBe(broken);
    expect(service.usable()).toBe(true);
  }
  // Readable again: its copy aside (tokens among them) goes.
  s.store.set(legacyConnectorKey("google"), readable);
  expect(s.start().report).toEqual({ adopted: [], removed: [], unreadable: [], left: [] });
  expect(s.store.get(UNREADABLE_CONNECTORS_KEY)).toBeUndefined();
  expect(s.row("google", "g1")).toBeDefined();
  // Missing: every Slack connection disconnected there.
  s.store.delete(legacyConnectorKey("slack"));
  expect(s.start().report.removed).toEqual([{ provider: "slack", house: "work", connection: "s1" }]);
  expect(s.store.connectorBindings.list("slack")).toEqual([]);
  // Missing with none of its kind: nothing at all.
  expect(s.start().report.removed).toEqual([]);
  expect(s.store.get(legacyConnectorKey("slack"))).toBeUndefined();
});

test("all or nothing: a re-adoption that fails midway changes no list and no binding, and the records answer fail-closed until one succeeds", () => {
  const s = setup();
  s.put("google", [v021("google", { pets: ["sibling"], writePolicy: "auto" })]);
  s.put("whatsapp", [v021("whatsapp", { pets: ["sibling"], writePolicy: "auto" })]);
  const lists = KINDS.map((kind) => s.store.get(legacyConnectorKey(kind)));
  const failing = new Proxy(s.store, { get(target, prop) {
    if (prop === "set") return (key: string, value: string) => { if (key === legacyConnectorKey("whatsapp")) throw new Error("disk full"); target.set(key, value); };
    const value: unknown = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  expect(() => s.bindings.adopt(failing, LISTS, HOUSES)).toThrow("disk full");
  expect(KINDS.map((kind) => s.store.get(legacyConnectorKey(kind)))).toEqual(lists);
  expect(s.store.connectorBindings.list()).toEqual([]);
  expect(s.bindings.usable()).toBe(false);
  expect(s.bindings.trouble()).toContain("disk full");
  expect(s.bindings.bots("google", "work", "g1")).toEqual([]);
  expect(s.bindings.policy("google", "work", "g1")).toBe("disabled");
  expect(() => s.bindings.choose("google", "work", "g1", { account: "x", names: ["sibling"], writePolicy: "auto" })).toThrow("can't be read now");
  // The next reload's try succeeds.
  s.bindings.adopt(s.store, LISTS, HOUSES);
  expect([s.bindings.usable(), s.bindings.bots("google", "work", "g1")]).toEqual([true, ["sibling"]]);
});

test("records that can't be read (the owner's migration failed): fail-closed, and never a throw into a reload", () => {
  const store = new SqliteStore(":memory:");
  const records = store.connectorBindings;
  const unreadable: ConnectorBindingStore = Object.assign(Object.create(records) as ConnectorBindingStore, { readable: () => false });
  const bindings = new ConnectorBindings(unreadable, { current: () => "i", dormant: () => undefined, ensure: () => "i" });
  expect(() => bindings.adopt(store, LISTS, HOUSES)).toThrow("can't be read");
  expect(bindings.follow(HOUSES)).toEqual([]);
  expect([bindings.usable(), bindings.bots("google", "work", "g1"), bindings.policy("google", "work", "g1"), bindings.pendingForgets()]).toEqual([false, [], "disabled", []]);
  expect(bindings.trouble()).toBe("Household's connector records can't be read: no bot can use any connector");
  expect(() => bindings.names("google", "work")).toThrow();
  const none = new ConnectorBindings(undefined, { current: () => "i", dormant: () => undefined, ensure: () => "i" }, { adopted: true });
  expect([none.usable(), none.bots("google", "work", "g1")]).toEqual([false, []]);
});

test("an owner's choice stamps each bot now; a bot kept keeps its incarnation; a reconnect carries them; a deleted bot comes off every binding; a removed workspace's bindings go, kept to forget for a kind not running", () => {
  const s = setup();
  s.bindings.adopt(s.store, LISTS, HOUSES);
  s.bindings.choose("google", "work", "g1", { account: "me", accountId: "s-1", names: ["sibling", "nobody", "(bots are chosen in Household 0.22 or later)"], writePolicy: "approval" });
  expect(s.row("google", "g1")).toMatchObject({ pets: [{ name: "sibling", incarnation: s.sibling }], writePolicy: "approval" });
  s.bindings.choose("google", "work", "g2", { account: "me", accountId: "s-1", names: ["sibling"], writePolicy: "auto", from: "g1" });
  expect(s.row("google", "g2")!.pets).toEqual([{ name: "sibling", incarnation: s.sibling }]);
  expect(s.bindings.forget("google", "work", "sibling")).toEqual(["g1", "g2"]);
  expect(s.bindings.bots("google", "work", "g2")).toEqual([]);
  s.bindings.choose("plugin-kind", "work", "p1", { account: "x", names: [], writePolicy: "disabled" });
  s.bindings.choose("google", "home", "g9", { account: "x", names: [], writePolicy: "disabled" });
  const dropped = s.bindings.follow([...HOUSES, { name: "home", pets: [] }], (provider) => provider !== "plugin-kind");
  expect(dropped).toEqual([]);
  const after = s.bindings.follow([{ name: "home", pets: [] }], (provider) => provider !== "plugin-kind");
  expect(after.map(({ provider, connection, pending }) => [provider, connection, pending]).sort()).toEqual([["google", "g1", false], ["google", "g2", false], ["plugin-kind", "p1", true]]);
  expect(s.bindings.pendingForgets()).toMatchObject([{ provider: "plugin-kind", house: "work", connection: "p1" }]);
  s.bindings.forgotten("plugin-kind", "work", "p1");
  expect(s.bindings.pendingForgets()).toEqual([]);
  expect(s.store.connectorBindings.list().map((row) => row.connection)).toEqual(["g9"]);
});

test("status and doctor: why no bot can use any connector, a list that can't be read, connections waiting to be forgotten, and the bindings taken from an older Household", () => {
  const s = setup();
  const label = (provider: string) => ({ google: "Google", slack: "Slack" })[provider] ?? provider;
  expect(connectorRecordLines(s.bindings, label)).toEqual({ problem: "Household has not read the connectors' bots yet: no bot can use any connector until it has", warnings: [], notes: [] });
  s.put("google", [v021("google", { pets: ["sibling"] })]);
  s.store.set(legacyConnectorKey("slack"), "{broken");
  s.bindings.adopt(s.store, LISTS, HOUSES);
  s.bindings.choose("plugin-kind", "work", "p1", { account: "x", names: [], writePolicy: "disabled" });
  s.bindings.follow([], (provider) => provider !== "plugin-kind");
  const lines = connectorRecordLines(s.bindings, label);
  expect(lines).toEqual({
    warnings: ["the Slack connections' list can't be read (it is not JSON): Household left it and its bots as they were, and kept a copy; no bot can use it until it is fixed or connected again", "1 plugin-kind connection(s) of removed workspaces wait to be forgotten until plugin-kind runs again"],
    notes: ["the bots of Google account me@example.org were taken from your choice in an older Household"],
  });
  expect(connectorRecordFindings({ connectorRecords: { problem: "none can", warnings: ["w"], notes: ["n"] } })).toEqual([{ ok: false, text: "none can" }, { ok: true, warning: true, text: "w" }, { ok: true, text: "n" }]);
});

test("a name no bot can have (the mark of a fail-closed entry) is never bound, even where every name has an incarnation", () => {
  const bindings = ConnectorBindings.alone((house, name) => `${house}/${name}`);
  bindings.choose("google", "work", "g1", { account: "me", names: [CONNECTOR_MARK, "sibling"], writePolicy: "auto" });
  expect(bindings.binding("google", "work", "g1")!.pets.map((pet) => pet.name)).toEqual(["sibling"]);
});

test("HIGH 1: until this start took the lists in, a deleted bot comes off older Households' entries too (as their own forgetBot did); an adoption that failed, a deletion, then one that succeeds binds no new bot of the name", () => {
  const s = setup();
  s.put("google", [v021("google", { pets: ["sibling", "chair"], writePolicy: "auto" }), closed("google", v021("google", { id: "g2" }))]);
  s.put("mail", [v021("mail", { pets: ["sibling"], sendPolicy: "auto" })]);
  const failing = new Proxy(s.store, { get(target, prop) {
    if (prop === "set") return () => { throw new Error("disk full"); };
    const value: unknown = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  expect(() => s.bindings.adopt(failing, LISTS, HOUSES)).toThrow("disk full");
  const marked = s.list("google")![1];
  // sibling deleted meanwhile (its deletion ran before the next try): off every older Household's entry, the marked one as it was.
  for (const kind of ["google", "mail"]) expect(s.bindings.forget(kind, "work", "sibling")).toEqual([]);
  expect(s.list("google")!.map((entry) => entry.pets)).toEqual([["chair"], [CONNECTOR_MARK]]);
  expect(s.list("google")![1]).toEqual(marked);
  expect(s.list("mail")![0]!.pets).toEqual([]);
  s.store.incarnations.retire(s.sibling);
  s.store.incarnations.ensure("work", "sibling", "bot");
  s.bindings.adopt(s.store, LISTS, HOUSES);
  expect(s.row("google", "g1")!.pets.map((pet) => pet.name)).toEqual(["chair"]);
  expect(s.row("mail", "e1")!.pets).toEqual([]);
  expect(s.bindings.bots("google", "work", "g1")).toEqual(["chair"]);
  // Taken in: a deletion now touches only the records (every entry is this Household's, fail-closed).
  const after = s.store.get(legacyConnectorKey("google"));
  s.bindings.forget("google", "work", "chair");
  expect(s.store.get(legacyConnectorKey("google"))).toBe(after);
  expect(s.bindings.bots("google", "work", "g1")).toEqual([]);
});

test("HIGH 1 side effect: Email's forgetBot before the lists are taken in neither throws on the guard nor writes a revision of its own", () => {
  const s = setup();
  s.put("mail", [v021("mail", { pets: ["sibling", "chair"], sendPolicy: "auto" }), v021("mail", { id: "e2", pets: ["chair"] })]);
  // A binding of chair's in the records from an earlier start (this start's adoption not run, or failed).
  s.store.connectorBindings.put({ provider: "mail", house: "work", connection: "e2", account: "me", pets: [{ name: "chair", incarnation: "c-1" }], writePolicy: "disabled", fields: { revision: "r1" }, createdAt: 1, updatedAt: 1 });
  const mail = new MailConnectors(s.store, { files: { read: async () => new Uint8Array(), save: async () => "" }, bindings: s.bindings });
  expect(() => mail.forgetBot("work", "chair")).not.toThrow();
  expect(s.list("mail")!.map((entry) => [entry.id, entry.pets, entry.revision])).toEqual([["e1", ["sibling"], "r1"], ["e2", [], "r1"]]);
  expect(s.row("mail", "e2")!.pets).toEqual([]);
});

test("records made alone bind no name they know no incarnation for (fail-closed); a kind running again drops its connections kept to forget (its own reload forgets them)", () => {
  const alone = ConnectorBindings.alone((_house, name) => (name === "sibling" ? "inc-1" : undefined));
  alone.choose("google", "work", "g1", { account: "me", names: ["sibling", "ghost"], writePolicy: "auto" });
  expect(alone.binding("google", "work", "g1")!.pets).toEqual([{ name: "sibling", incarnation: "inc-1" }]);
  const s = setup();
  s.bindings.adopt(s.store, LISTS, HOUSES);
  s.bindings.choose("whatsapp", "work", "w1", { account: "x", names: [], writePolicy: "disabled" });
  s.bindings.follow([], (provider) => provider !== "whatsapp");
  expect(s.bindings.pendingForgets().map((row) => row.connection)).toEqual(["w1"]);
  s.bindings.follow([], () => true);
  expect(s.bindings.pendingForgets()).toEqual([]);
});

test("a deletion before re-adoption that leaves an older Household's entry as exactly the fail-closed shape leaves it with no bots, so it still reads as a choice: a bot bound in v0.22 never comes back with its old access", () => {
  const s = setup();
  // v0.22: chair with full access on g1, its entry fail-closed with the mark.
  s.put("google", [closed("google", v021("google"))]);
  s.bindings.adopt(s.store, LISTS, HOUSES);
  s.bindings.choose("google", "work", "g1", { account: "me", names: ["chair"], writePolicy: "auto" });
  // v0.21: the owner adds sibling beside the mark (read only as shown); sibling's deletion runs at the next start,
  // before the lists are taken in.
  const [entry] = s.list("google")!;
  s.put("google", [{ ...entry, pets: [CONNECTOR_MARK, "sibling"] }]);
  const next = new ConnectorBindings(s.store.connectorBindings, {
    current: (house, name) => s.store.incarnations.current(house, name)?.id,
    dormant: () => undefined,
    ensure: (house, name) => s.store.incarnations.ensure(house, name, "bot")?.id,
  }, { legacy: { kv: s.store, lists: LISTS } });
  next.forget("google", "work", "sibling");
  expect(s.list("google")![0]!.pets).toEqual([]);
  next.adopt(s.store, LISTS, HOUSES);
  expect([next.bots("google", "work", "g1"), next.policy("google", "work", "g1")]).toEqual([[], "disabled"]);
});
