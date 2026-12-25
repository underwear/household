import { expect, test } from "bun:test";

import { PluginHost, PortBook, type LegacyGrant } from "../../src/app/plugin-host";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { LEGACY_CONNECTOR_LISTS } from "../../src/app/connectors";
import type { BundledPlugin } from "../../src/app/plugins";
import { CONNECTOR_MARK, failClosedBinding, failClosedProblem, guardedConnectorList, legacyConnectorKey } from "../../src/core/connector-lists";
import { KV_LIST_MAX, KV_VALUE_MAX_BYTES, type PluginContext } from "../../src/core/plugin";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { V021_ENTRIES, V021_READERS } from "./connector-list-fixtures";

/*
 * `ctx.kv` (p4-design.md §2.3, D4, N1): a plugin reads and writes only its own keys (`p.<id>.`) and those its legacy grant
 * names; `list` takes a prefix inside its own or a granted prefix only; a connector list an older Household reads is
 * stored only with every connection's bots and access fail-closed, with the mark.
 */

const GRANTS: Record<string, LegacyGrant> = {
  cal: { kv: { keys: ["house.connectors.google.v1", "house.connectors.slack.v1", "house.connectors.mail.v1"], prefixes: ["calendar."] } },
};

function host(id = "cal", grants: string[] = ["storage"]) {
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  let ctx: PluginContext | undefined;
  const bundled: BundledPlugin = {
    manifest: { name: `household-plugin-${id}`, version: "1.0.0", type: "module", household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants } },
    load: async () => ({ activate: (given: PluginContext) => { ctx = given; return undefined; } }),
  };
  const plugins = new PluginHost({
    stateDir, version: "0.21.3", bundled: [bundled], records: store.plugins, legacy: GRANTS,
    log: { info() {}, warn() {}, error() {} }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
    kv: store, connectorLists: new Map([...LEGACY_CONNECTOR_LISTS].map(([kind, shape]) => [legacyConnectorKey(kind), shape])),
    timeouts: { describe: 200, activate: 200, deactivate: 200, inFlight: 200 },
  });
  const start = async () => { plugins.discover(); await plugins.prepare({ [id]: { enabled: true } }); await plugins.activateAll(); return ctx!; };
  return { plugins, store, start };
}

test("its own keys and its granted ones: read, written, deleted and listed; anything else refused, a neighbour's never reached", async () => {
  const { store, start } = host();
  const { kv } = await start();
  store.set("p.other.secret", "another plugin's");
  store.set("house.connectors.writes.v1", "core's");
  store.set("calendar.x", "granted by prefix");
  kv!.set("p.cal.token", "mine");
  expect(kv!.get("p.cal.token")).toBe("mine");
  expect(store.get("p.cal.token")).toBe("mine");
  expect(kv!.get("calendar.x")).toBe("granted by prefix");
  kv!.set("calendar.y", "written by prefix");
  expect(kv!.list("p.cal.")).toEqual([{ key: "p.cal.token", value: "mine" }]);
  expect(kv!.list("calendar.")).toEqual([{ key: "calendar.x", value: "granted by prefix" }, { key: "calendar.y", value: "written by prefix" }]);
  kv!.delete("p.cal.token");
  expect(store.get("p.cal.token")).toBeUndefined();
  for (const key of ["p.other.secret", "p.cal", "p.calx.y", "house.connectors.writes.v1", "chat.last-place.x", "", "x".repeat(257), "p.cal.\n", "p.cal.é"]) {
    expect(() => kv!.get(key)).toThrow(/plugin Cal may (not use the key|use keys of)/);
    expect(() => kv!.set(key, "x")).toThrow(/plugin Cal may (not use the key|use keys of)/);
    expect(() => kv!.delete(key)).toThrow(/plugin Cal may (not use the key|use keys of)/);
  }
  expect(store.get("p.other.secret")).toBe("another plugin's");
  // Listing: only within its own prefix or a granted prefix; an exact key granted is reached by get and set alone.
  for (const prefix of ["", "p.", "p.ca", "house.connectors.", "house.connectors.google", "cal"]) expect(() => kv!.list(prefix)).toThrow("plugin Cal may list keys under p.cal. only, or under calendar.");
  // Matching is literal: no pattern.
  store.set("p.calXsecret", "not its");
  expect(kv!.list("p.cal.")).toEqual([]);
  expect(() => kv!.get("p.cal%")).toThrow("may not use the key");
});

test("bounds: a value of at most 1 MiB, text only; a list gives at most 10 000 rows", async () => {
  const { start } = host();
  const { kv } = await start();
  expect(() => kv!.set("p.cal.big", "x".repeat(KV_VALUE_MAX_BYTES + 1))).toThrow("plugin Cal may store at most 1 MiB under one key");
  expect(() => kv!.set("p.cal.n", 5 as unknown as string)).toThrow("plugin Cal may store text only");
  kv!.set("p.cal.big", "é".repeat(KV_VALUE_MAX_BYTES / 2));
  for (let index = 0; index < KV_LIST_MAX + 5; index++) kv!.set(`p.cal.row.${String(index).padStart(5, "0")}`, "r");
  expect(kv!.list("p.cal.row.")).toHaveLength(KV_LIST_MAX);
});

test("without the grant storage there is no ctx.kv", async () => {
  const { start } = host("cal", []);
  expect((await start()).kv).toBeUndefined();
});

test("N1: a legacy connector list is stored only fail-closed with the mark; real bots, a policy or a list that is none are refused, nothing written", async () => {
  const { store, start } = host();
  const { kv } = await start();
  const google = (entry: Record<string, unknown>) => JSON.stringify([{ ...V021_ENTRIES.google, ...entry }]);
  const before = google(failClosedBinding(LEGACY_CONNECTOR_LISTS.get("google")!));
  store.set("house.connectors.google.v1", before);
  for (const bad of [
    google({ pets: ["sibling"], writePolicy: "disabled" }),
    google({ pets: [CONNECTOR_MARK, "sibling"], writePolicy: "disabled" }),
    google({ pets: [], writePolicy: "disabled" }),
    google({ pets: [CONNECTOR_MARK], writePolicy: "approval" }),
    JSON.stringify([{ ...V021_ENTRIES.google, writePolicy: undefined }]),
    "{}", "not json", JSON.stringify(["a string"]),
  ]) {
    expect(() => kv!.set("house.connectors.google.v1", bad)).toThrow("plugin Cal tried to store a connection's bots or access; those are Household's");
    expect(store.get("house.connectors.google.v1")).toBe(before);
  }
  // A refreshed token, its binding fields untouched: stored.
  const refreshed = google({ ...failClosedBinding(LEGACY_CONNECTOR_LISTS.get("google")!), refreshToken: "rt-2" });
  kv!.set("house.connectors.google.v1", refreshed);
  expect(store.get("house.connectors.google.v1")).toBe(refreshed);
  kv!.set("house.connectors.google.v1", "[]");
  // Slack's allowWrite and Mail's writePolicy are binding fields too.
  const slack = (entry: Record<string, unknown>) => JSON.stringify([{ ...V021_ENTRIES.slack, ...entry }]);
  const mail = (entry: Record<string, unknown>) => JSON.stringify([{ ...V021_ENTRIES.mail, ...entry }]);
  expect(() => kv!.set("house.connectors.slack.v1", slack({ allowWrite: true }))).toThrow("those are Household's");
  expect(() => kv!.set("house.connectors.slack.v1", slack({ allowWrite: undefined }))).toThrow("those are Household's");
  kv!.set("house.connectors.slack.v1", slack({ token: "xoxp-x" }));
  expect(() => kv!.set("house.connectors.mail.v1", mail({ writePolicy: "auto" }))).toThrow("those are Household's");
  expect(() => kv!.set("house.connectors.mail.v1", mail({ sendPolicy: "auto" }))).toThrow("those are Household's");
  kv!.set("house.connectors.mail.v1", mail({}));
  kv!.set("house.connectors.mail.v1", mail({ writePolicy: "disabled" }));
  // A key it is not granted stays refused whatever its value.
  expect(() => kv!.set("house.connectors.microsoft.v1", "[]")).toThrow("may not use the key");
});

test("the seam for core's own writers (P4.4): the same check, a throw before anything is written", () => {
  const shape = LEGACY_CONNECTOR_LISTS.get("whatsapp")!;
  const fine = [{ ...V021_ENTRIES.whatsapp, ...failClosedBinding(shape) }];
  expect(guardedConnectorList("whatsapp", shape, fine)).toBe(fine);
  expect(() => guardedConnectorList("whatsapp", shape, [{ ...V021_ENTRIES.whatsapp, pets: ["sibling"], writePolicy: "auto" }])).toThrow("Household was about to store the bots or access of a whatsapp connection in its list (an entry names bots); nothing was written");
});

test("minor 2: every entry v0.21's readers dereference is present and of its type: a list that would crash them is refused, one that passes reads cleanly and binds no bot", async () => {
  const { start } = host();
  const { kv } = await start();
  for (const [kind, entry] of Object.entries(V021_ENTRIES)) {
    const shape = LEGACY_CONNECTOR_LISTS.get(kind)!;
    // What passes the guard: v0.21's readers take it, and bind no bot of the workspace.
    expect(failClosedProblemOf(kind, entry)).toBeUndefined();
    const read = V021_READERS[kind]!([structuredClone(entry)]);
    expect([kind, read.bound]).toEqual([kind, [CONNECTOR_MARK]]);
    // Each typed field missing or of another type: v0.21 would crash or misread; the guard refuses it first.
    for (const field of Object.keys(shape.types ?? {})) {
      for (const bad of [undefined, 5, null]) {
        if (bad === 5 && shape.types![field] === "number") continue;
        const broken = { ...entry, [field]: bad };
        expect([kind, field, failClosedProblemOf(kind, broken) !== undefined]).toEqual([kind, field, true]);
      }
    }
  }
  // The reproduction: a Google entry without its services would crash v0.21's view; ctx.kv refuses it.
  const broken = { ...V021_ENTRIES.google, services: undefined };
  expect(() => V021_READERS.google!([broken])).toThrow();
  const grantedKeys: Record<string, string> = { google: "house.connectors.google.v1" };
  expect(() => kv!.set(grantedKeys.google!, JSON.stringify([broken]))).toThrow("those are Household's");
});

const failClosedProblemOf = (kind: string, entry: unknown) => failClosedProblem(LEGACY_CONNECTOR_LISTS.get(kind)!, entry);
