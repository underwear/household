import { expect, test } from "bun:test";
import { buildConnectors, connectorToolProviders, everyConnector, listed, type ConnectorKind, type ConnectorOptions, type ConnectorService } from "../../src/app/connectors";
import { ConnectorWrites, type ConnectorProvider } from "../../src/app/connector-writes";
import { ProviderHealth } from "../../src/app/provider-health";
import { Revocations, type CallerGate } from "../../src/app/revocations";
import type { ConnectorSummary } from "../../src/core/connectors";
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
    const kinds = connectorToolProviders(connectors).flatMap((provider) => provider.tools()).map((tool) => /^household_connectors_([a-z]+)_/.exec(tool.name)?.[1]);
    expect([...new Set(kinds)]).toEqual(["mail", "whatsapp", "microsoft", "slack", "google"]);
  } finally { for (const connector of connectors) connector.stop(); }
});

test("without WhatsApp's store, WhatsApp is not offered", () => {
  const connectors = buildConnectors(options(false));
  try {
    expect(connectors.map((each) => each.provider)).toEqual(["google", "microsoft", "mail", "slack"]);
  } finally { for (const connector of connectors) connector.stop(); }
});

/** A kind of connector whose every step can be made to fail, and what it was told. */
function fakeKind(provider: ConnectorProvider, failing: Partial<Record<"build" | "setHouses" | "stop" | "forgetBot" | "boundBots" | "tools", boolean>>) {
  const seen = { houses: undefined as House[] | undefined, stopped: false, forgotten: [] as string[], gate: undefined as CallerGate | undefined, builds: 0 };
  const fail = (step: keyof typeof failing) => { if (failing[step]) throw new Error(`${provider} ${step} failed: token sk-secret-value`); };
  const kind: ConnectorKind = {
    provider, label: `Fake ${provider}`,
    build: (gate): ConnectorService => {
      seen.builds++;
      fail("build");
      seen.gate = gate;
      return {
        setHouses: (houses) => { fail("setHouses"); seen.houses = houses; },
        accounts: (caller) => (gate.revoked(caller) ? [] : [{ id: `${provider}-1` }]),
        tools: () => { fail("tools"); return [{ name: `${provider}_read`, description: "", inputSchema: { type: "object" }, call: async () => "ok" }]; },
        routes: Object.assign(async () => undefined, { summary: (house: string): ConnectorSummary => ({ kind: provider, label: `Fake ${provider}`, ready: true, connect: "form", accounts: [{ id: `${provider}-1`, account: house, bots: ["alice"], access: "disabled", needsReconnect: false }] }) }),
        boundBots: () => { fail("boundBots"); return ["alice"]; },
        forgetBot: (_house, pet) => { fail("forgetBot"); seen.forgotten.push(pet); },
        stop: () => { fail("stop"); seen.stopped = true; },
      };
    },
  };
  return { kind, seen, failing };
}

const HOUSE: House = { name: "home", pets: [{ name: "alice" }], channels: [], people: { owners: [] }, network: { kind: "allowlist", allow: [] } };
const ALICE = { house: "home", pet: "alice" };

function isolatedSet(failing: Partial<Record<"build" | "setHouses" | "stop" | "forgetBot" | "boundBots" | "tools", boolean>>) {
  const health = new ProviderHealth();
  const logged: string[] = [];
  const gate = new Revocations();
  const bad = fakeKind("slack", failing);
  const good = fakeKind("mail", {});
  const connectors = buildConnectors({ ...options(false), gate, health, failed: (text) => logged.push(text) }, [good.kind, bad.kind]);
  return { health, logged, gate, bad, good, connectors, slack: connectors.find((each) => each.provider === "slack")!, mail: connectors.find((each) => each.provider === "mail")! };
}

test("a connector whose update fails is degraded and refuses its callers; the others are updated; the next reload that works clears it", () => {
  const { health, logged, bad, good, connectors, slack, mail } = isolatedSet({ setHouses: true });
  for (const connector of connectors) connector.setHouses([HOUSE]);
  expect(good.seen.houses).toEqual([HOUSE]);
  expect(health.list()).toEqual([{ what: "connector Fake slack", reason: "its bots' access could not be updated, so none of its bots may use it" }]);
  // Logged with what failed; the reason itself never carries the error's words.
  expect(logged).toEqual(["connector Fake slack is not working: its bots' access could not be updated, so none of its bots may use it"]);
  expect(JSON.stringify(health.list())).not.toContain("sk-secret-value");
  // Fails closed: every caller check of the degraded one refuses, the others' admit.
  expect(bad.seen.gate!.revoked(ALICE)).toBe(true);
  expect(good.seen.gate!.revoked(ALICE)).toBe(false);
  expect(slack.accounts(ALICE)).toEqual([]);
  expect(mail.accounts(ALICE)).toEqual([{ id: "mail-1" }]);
  // Shown with why in its summary; the healthy one's summary unchanged.
  expect(slack.routes.summary!("home").trouble).toBe("its bots' access could not be updated, so none of its bots may use it");
  expect(mail.routes.summary!("home")).not.toHaveProperty("trouble");

  bad.failing.setHouses = false;
  for (const connector of connectors) connector.setHouses([HOUSE]);
  expect(health.list()).toEqual([]);
  expect(bad.seen.houses).toEqual([HOUSE]);
  expect(bad.seen.gate!.revoked(ALICE)).toBe(false);
  expect(slack.accounts(ALICE)).toEqual([{ id: "slack-1" }]);
  expect(slack.routes.summary!("home")).not.toHaveProperty("trouble");
});

test("a revocation still reaches the degraded connector's callers: refused whatever its update did", () => {
  const { gate, bad, good, connectors } = isolatedSet({ setHouses: true });
  for (const connector of connectors) connector.setHouses([HOUSE]);
  gate.revoke([ALICE]);
  expect(bad.seen.gate!.revoked(ALICE)).toBe(true);
  expect(good.seen.gate!.revoked(ALICE)).toBe(true);
  // Recovered, it still refuses the revoked one.
  bad.failing.setHouses = false;
  for (const connector of connectors) connector.setHouses([HOUSE]);
  expect(bad.seen.gate!.revoked(ALICE)).toBe(true);
});

test("a connector that cannot be made is degraded, offers nothing and answers its own paths with why; a reload makes it", async () => {
  const { health, bad, slack, mail, connectors } = isolatedSet({ build: true });
  expect(health.list()).toEqual([{ what: "connector Fake slack", reason: "it could not be started, so its bots can't use it" }]);
  expect(() => slack.tools()).toThrow("connector Fake slack is not working now");
  expect(mail.tools().map((tool) => tool.name)).toEqual(["mail_read"]);
  expect(slack.accounts(ALICE)).toEqual([]);
  expect(() => slack.boundBots("home")).toThrow("not working");
  const answer = await slack.routes(new Request("http://household/api/houses/home/connectors/slack"));
  expect(answer!.status).toBe(503);
  expect(((await answer!.json()) as { error: string }).error).toBe("Fake slack is not working now: it could not be started, so its bots can't use it");
  expect(await slack.routes(new Request("http://household/api/houses/home/connectors/mail"))).toBeUndefined();
  expect(slack.routes.summary!("home")).toEqual({ kind: "slack", label: "Fake slack", ready: false, connect: "admin", accounts: [], trouble: "it could not be started, so its bots can't use it" });
  // Its stop has nothing to stop, and fails nothing.
  expect(() => slack.stop()).not.toThrow();
  bad.failing.build = false;
  for (const connector of connectors) connector.setHouses([HOUSE]);
  expect(bad.seen.builds).toBe(2);
  expect(health.list()).toEqual([]);
  expect(slack.tools().map((tool) => tool.name)).toEqual(["slack_read"]);
  expect(bad.seen.houses).toEqual([HOUSE]);
});

test("a connector whose stop fails is degraded; the others stop", () => {
  const { health, good, connectors } = isolatedSet({ stop: true });
  for (const connector of connectors) connector.stop();
  expect(good.seen.stopped).toBe(true);
  expect(health.list().map((each) => each.reason)).toEqual(["it did not stop cleanly"]);
});

test("a bot's deletion reaches every connector, one failing included, and the failure is said after", () => {
  const { health, good, connectors } = isolatedSet({ forgetBot: true });
  expect(() => everyConnector(connectors, (connector) => connector.forgetBot("home", "alice"))).toThrow("connector Fake slack is not working now");
  expect(good.seen.forgotten).toEqual(["alice"]);
  expect(health.list().map((each) => each.reason)).toEqual(["a deleted bot could not be taken off its accounts, so none of its bots may use it"]);
});

test("each connector's tools are a provider of their own, in a bot's tool list's order, named for the owner", () => {
  const connectors = buildConnectors(options(true));
  try {
    expect(connectorToolProviders(connectors).map((provider) => [provider.id, provider.label])).toEqual([
      ["connectors/mail", "connector Email's tools"], ["connectors/whatsapp", "connector WhatsApp's tools"], ["connectors/microsoft", "connector Microsoft To Do's tools"],
      ["connectors/slack", "connector Slack's tools"], ["connectors/google", "connector Google's tools"],
    ]);
  } finally { for (const connector of connectors) connector.stop(); }
});
