import { expect, test } from "bun:test";
import { buildConnectors, connectorTools, listed, type ConnectorOptions } from "../../src/app/connectors";
import { ConnectorWrites } from "../../src/app/connector-writes";
import { Revocations } from "../../src/app/revocations";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { House } from "../../src/core/household";

function options(withWhatsApp: boolean): ConnectorOptions {
  const store = new SqliteStore(":memory:");
  return {
    store, writes: new ConnectorWrites(store), incarnation: () => undefined, gate: new Revocations(), mailApproval: { ask: async () => "denied" },
    files: () => ({ read: async () => new Uint8Array(), save: async () => "inbox/x" }),
    ...(withWhatsApp ? { whatsapp: store.whatsapp } : {}),
    log: () => undefined,
  };
}

test("the registry yields every kind of connector once, in the order a reload tells them, and lists them in the admin's order", () => {
  const connectors = buildConnectors(options(true));
  try {
    expect(connectors.map((each) => each.provider)).toEqual(["google", "microsoft", "mail", "slack", "whatsapp"]);
    expect(new Set(connectors.map((each) => each.provider)).size).toBe(5);
    expect(listed(connectors).map((each) => each.provider)).toEqual(["google", "slack", "microsoft", "mail", "whatsapp"]);
    // Each answers for itself: summaries for `/connectors`, tools of its own, no accounts for a bot bound to none.
    const house: House = { name: "home", pets: [{ name: "alice" }], channels: [], people: { owners: [] }, network: { kind: "allowlist", allow: [] } };
    for (const connector of connectors) connector.setHouses([house]);
    expect(listed(connectors).map((each) => each.routes.summary?.("home").kind)).toEqual(["google", "slack", "microsoft", "mail", "whatsapp"]);
    for (const connector of connectors) {
      expect(connector.tools().length).toBeGreaterThan(0);
      expect(connector.accounts({ house: "home", pet: "alice" })).toEqual([]);
      expect(connector.boundBots("home")).toEqual([]);
    }
    // A bot's tool list has the kinds' tools in their own order.
    const kinds = connectorTools(connectors).map((tool) => /^household_connectors_([a-z]+)_/.exec(tool.name)?.[1]);
    expect([...new Set(kinds)]).toEqual(["mail", "whatsapp", "microsoft", "slack", "google"]);
  } finally { for (const connector of connectors) connector.stop(); }
});

test("without WhatsApp's store, WhatsApp is not offered", () => {
  const connectors = buildConnectors(options(false));
  try {
    expect(connectors.map((each) => each.provider)).toEqual(["google", "microsoft", "mail", "slack"]);
  } finally { for (const connector of connectors) connector.stop(); }
});
