import { expect, test } from "bun:test";
import { accessRevision } from "../../src/app/connector-host";
import type { ConnectorWritePolicy } from "../../src/core/connector-write-policy";
import { buildConnectors, connectionGone, connector, connectorAccessRoutes, LEGACY_CONNECTOR_LISTS, type Connector, connectorToolProviders, everyConnector, listed, type ConnectorKind, type ConnectorOptions, type ConnectorService } from "../../src/app/connectors";
import { ConnectorWrites, type ConnectorProvider } from "../../src/app/connector-writes";
import { connectorKey, ProviderHealth } from "../../src/app/provider-health";
import { BotScopes } from "../../src/app/bot-scoped";
import { MailConnectors } from "../../src/app/mail-connectors";
import { mailConnectorRoutes } from "../../src/app/mail-connector-routes";
import { mailConnectorTools } from "../../src/app/mail-connector-tools";
import { Revocations, type CallerGate } from "../../src/app/revocations";
import { BINDINGS_UNAVAILABLE, BindingsUnavailable } from "../../src/app/connector-host";
import type { ConnectorSummary } from "../../src/core/connectors";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { spyOn } from "bun:test";
import type { House } from "../../src/core/household";
import { recordedBindings, V021_ENTRIES } from "./connector-list-fixtures";
import { CONNECTOR_MARK, failClosedBinding } from "../../src/core/connector-lists";

function options(withWhatsApp: boolean): ConnectorOptions {
  const store = new SqliteStore(":memory:");
  return {
    store, writes: new ConnectorWrites(store), incarnation: () => undefined, bindings: recordedBindings(store), gate: new Revocations(), mailApproval: { ask: async () => "denied" },
    files: () => ({ read: async () => new Uint8Array(), save: async () => "inbox/x" }),
    ...(withWhatsApp ? { whatsapp: store.whatsapp } : {}),
    log: () => undefined,
  };
}

test("the registry yields every kind of connector once, in the order a reload tells them, and lists them in the admin's order", () => {
  const connectors = buildConnectors(options(true));
  try {
    expect(connectors.map((each) => each.provider)).toEqual(["mail", "whatsapp"]);
    expect(new Set(connectors.map((each) => each.provider)).size).toBe(2);
    expect(listed(connectors).map((each) => each.provider)).toEqual(["mail", "whatsapp"]);
    // Each answers for itself: summaries for `/connectors`, tools of its own, no accounts for a bot bound to none.
    const house: House = { name: "home", pets: [{ name: "alice" }], channels: [], people: { owners: [] }, network: { kind: "allowlist", allow: [] } };
    for (const connector of connectors) connector.setHouses([house]);
    expect(listed(connectors).map((each) => each.routes.summary?.("home").kind)).toEqual(["mail", "whatsapp"]);
    for (const connector of connectors) {
      expect(connector.tools().length).toBeGreaterThan(0);
      expect(connector.accounts({ house: "home", pet: "alice" })).toEqual([]);
      expect(connector.boundBots("home")).toEqual([]);
    }
    // A bot's tool list has the kinds' tools in their own order.
    const kinds = connectorToolProviders(connectors).flatMap((provider) => provider.tools()).map((tool) => /^household_connectors_([a-z]+)_/.exec(tool.name)?.[1]);
    expect([...new Set(kinds)]).toEqual(["mail", "whatsapp"]);
  } finally { for (const connector of connectors) connector.stop(); }
});

test("without WhatsApp's store, WhatsApp is not offered", () => {
  const connectors = buildConnectors(options(false));
  try {
    expect(connectors.map((each) => each.provider)).toEqual(["mail"]);
  } finally { for (const connector of connectors) connector.stop(); }
});

/** A kind of connector whose every step can be made to fail, and what it was told. */
function fakeKind(provider: ConnectorProvider, failing: Partial<Record<"build" | "setHouses" | "stop" | "forgetBot" | "boundBots" | "tools" | "summary", boolean>>) {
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
        routes: Object.assign(async () => undefined, { summary: (house: string): ConnectorSummary => (fail("summary"), { kind: provider, label: `Fake ${provider}`, ready: true, connect: "form", accounts: [{ id: `${provider}-1`, account: house, bots: ["alice"], access: "disabled", needsReconnect: false }] }) }),
        boundBots: () => { fail("boundBots"); return ["alice"]; },
        forgetBot: (_house, pet) => { fail("forgetBot"); seen.forgotten.push(pet); },
        secretValues: () => [`${provider}-token-value`],
        stop: () => { fail("stop"); seen.stopped = true; },
      };
    },
  };
  return { kind, seen, failing };
}

const HOUSE: House = { name: "home", pets: [{ name: "alice" }], channels: [], people: { owners: [] }, network: { kind: "allowlist", allow: [] } };
const ALICE = { house: "home", pet: "alice" };

function isolatedSet(failing: Partial<Record<"build" | "setHouses" | "stop" | "forgetBot" | "boundBots" | "tools" | "summary", boolean>>) {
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

test("Household's connector records unreadable are not a connector's failure: never marked, its tools listed, no accounts for a bot, the records' words said to whoever asked", async () => {
  const health = new ProviderHealth();
  const logged: string[] = [];
  const records = () => { throw new BindingsUnavailable(); };
  const kind: ConnectorKind = {
    provider: "mail", label: "Fake mail",
    build: (): ConnectorService => ({
      setHouses: records, accounts: records, boundBots: records, forgetBot: records,
      tools: () => [{ name: "mail_read", description: "", inputSchema: { type: "object" }, call: async () => records() }],
      routes: Object.assign(async () => undefined, { summary: (): ConnectorSummary => ({ kind: "mail", label: "Fake mail", ready: true, connect: "form", accounts: [] }) }),
      secretValues: () => [], stop: () => {},
    }),
  };
  const [mail] = buildConnectors({ ...options(false), health, failed: (text) => logged.push(text) }, [kind]);
  mail!.setHouses([HOUSE]);
  expect(mail!.accounts(ALICE)).toEqual([]);
  expect(() => mail!.boundBots("home")).toThrow(BINDINGS_UNAVAILABLE);
  expect(() => everyConnector([mail!], (connector) => connector.forgetBot("home", "alice"))).toThrow(BINDINGS_UNAVAILABLE);
  expect(mail!.tools().map((tool) => tool.name)).toEqual(["mail_read"]);
  expect([health.list(), logged]).toEqual([[], []]);
  expect(mail!.routes.summary!("home")).not.toHaveProperty("trouble");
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
  expect(slack.routes.summary!("home")).toEqual({ kind: "slack", label: "Fake slack", ready: false, connect: "admin", accounts: [], trouble: "it could not be started, so its bots can't use it", notWorking: true });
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
      ["connectors/mail", "connector Email's tools"], ["connectors/whatsapp", "connector WhatsApp's tools"],
    ]);
  } finally { for (const connector of connectors) connector.stop(); }
});

test("a bot's deletion with a connector not working still forgets the bot in every other scope, then says the failure", async () => {
  const { connectors } = isolatedSet({ forgetBot: true });
  const forgotten: string[] = [];
  const scope = (name: string) => ({ scope: name, forgetBot: (_house: string, pet: string) => { forgotten.push(`${name} ${pet}`); } });
  const scopes = new BotScopes(scope("records"), [
    scope("mailbox"),
    { scope: "connector bindings", forgetBot: (house, pet, incarnation) => everyConnector(connectors, (connector) => connector.forgetBot(house, pet, incarnation)) },
    scope("history allowance"), scope("previews"), scope("metrics"),
  ]);
  await expect(scopes.forget("home", "alice")).rejects.toThrow("connector Fake slack is not working now");
  expect(forgotten).toEqual(["records alice", "mailbox alice", "history allowance alice", "previews alice", "metrics alice"]);
});

test("a connector's failure is logged redacted of its own secrets; while it could not be made, the error's words are withheld", () => {
  const logged: string[] = [];
  const secretsSeen: (readonly string[] | "unreadable")[] = [];
  const bad = fakeKind("slack", { setHouses: true });
  const unmade = fakeKind("google", { build: true });
  const connectors = buildConnectors({ ...options(false), failed: (text, _error, secrets) => {
    logged.push(text);
    try { secretsSeen.push(secrets()); } catch { secretsSeen.push("unreadable"); }
  } }, [bad.kind, unmade.kind]);
  // The start's reload, right after the first attempt, tries again without a second line; each later reload says so.
  connectors.forEach((connector) => connector.setHouses([HOUSE]));
  expect(logged).toEqual(["connector Fake google is not working: it could not be started, so its bots can't use it", "connector Fake slack is not working: its bots' access could not be updated, so none of its bots may use it"]);
  connectors.forEach((connector) => connector.setHouses([HOUSE]));
  expect(logged.slice(2)).toEqual(["connector Fake slack is not working: its bots' access could not be updated, so none of its bots may use it", "connector Fake google is not working: it could not be started, so its bots can't use it"]);
  expect(secretsSeen).toEqual(["unreadable", ["slack-token-value"], ["slack-token-value"], "unreadable"]);
});

test("a connector's update is all or nothing: one that fails as it reads changes nothing, and the next sees the callers lost since the last it took", () => {
  const store = new SqliteStore(":memory:");
  // Its entry as Household 0.22 keeps it (fail-closed with the mark), alice bound in Household's records.
  store.set("house.connectors.mail.v1", JSON.stringify([{ ...V021_ENTRIES.mail, id: "e1", house: "home", pets: [CONNECTOR_MARK] }]));
  const bindings = recordedBindings(store);
  bindings.choose("mail", "home", "e1", { account: "me@example.org", names: ["alice"], writePolicy: "disabled" });
  let broken = false;
  const flaky = new Proxy(store, { get(target, prop) {
    if (prop === "get" && broken) return () => { throw new Error("the store could not be read"); };
    const value: unknown = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const mail = new MailConnectors(flaky, { files: options(false).files(), bindings });
  mail.setHouses([HOUSE]);
  // Work under way for alice's connection.
  const work = new AbortController();
  (mail as unknown as { active: Map<string, AbortController> }).active.set("e1", work);
  const without = [{ ...HOUSE, pets: [] }];
  broken = true;
  expect(() => mail.setHouses(without)).toThrow("the store could not be read");
  expect(work.signal.aborted).toBe(false);
  broken = false;
  mail.setHouses(without);
  expect(work.signal.aborted).toBe(true);
});

test("a summary that fails is the request's failure, as before, unless its connector is marked: then its name and why", () => {
  const { bad, slack, connectors } = isolatedSet({ summary: true });
  for (const connector of connectors) connector.setHouses([HOUSE]);
  expect(() => slack.routes.summary!("home")).toThrow("slack summary failed");
  bad.failing.setHouses = true;
  for (const connector of connectors) connector.setHouses([HOUSE]);
  expect(slack.routes.summary!("home")).toEqual({ kind: "slack", label: "Fake slack", ready: false, connect: "admin", accounts: [], trouble: "its bots' access could not be updated, so none of its bots may use it", notWorking: true });
});

test("a connector's own approvals' fresh cards and closing lines reach it while it is made; one not made, or failing at it, posts none and closes none", async () => {
  const record = { id: "a-1" } as Parameters<NonNullable<ConnectorService["closing"]>>[0];
  const reposted: string[][] = [];
  let fails = false, builds = 0;
  const kind: ConnectorKind = {
    provider: "mail", label: "Email",
    build: (): ConnectorService => {
      builds++;
      if (builds === 1) throw new Error("not made");
      return {
        ...fakeKind("mail", {}).kind.build(new Revocations()),
        repost: async (ids) => { if (fails) throw new Error("repost failed"); reposted.push([...ids]); },
        closing: (shown) => { if (fails) throw new Error("closing failed"); return shown.id === "a-1" ? { text: "card", line: "Sent ✓" } : undefined; },
      };
    },
  };
  const [connector] = buildConnectors(options(false), [kind]);
  // Not made: nothing posted, nothing closed.
  await connector!.repost!(["a-1"]);
  expect(connector!.closing!(record)).toBeUndefined();
  connector!.setHouses([HOUSE]);
  await connector!.repost!(["a-1"]);
  expect(reposted).toEqual([["a-1"]]);
  expect(connector!.closing!(record)).toEqual({ text: "card", line: "Sent ✓" });
  fails = true;
  await connector!.repost!(["a-1"]);
  expect(connector!.closing!(record)).toBeUndefined();
  connector!.stop();
});

test("disconnecting any kind's connection cancels what waits for approval on it (a change, an email), saying which connector; another connection's change waits on", async () => {
  // A disconnect that revokes at its provider, best effort, is answered here: never sent anywhere.
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json({ ok: true })) as unknown as typeof fetch);
  const base = options(true);
  const store = base.store as SqliteStore;
  const connectors = buildConnectors(base);
  try {
    for (const connector of connectors) connector.setHouses([HOUSE]);
    const labels: Record<string, string> = { google: "Google", microsoft: "Microsoft To Do", mail: "email", slack: "Slack", whatsapp: "WhatsApp" };
    const service = base.writes.service;
    let made = 0;
    /** A record waiting for approval on `connection` of `kind`, carried out by nothing here (never decided). */
    const waiting = (kind: string, connection: string, keyNamespace: "writes" | "smtp" = "writes") => {
      const id = `rec-${kind}-${++made}`;
      service.create({
        id, provider: `connector:${kind}`, operation: keyNamespace === "smtp" ? "messages.send" : "things.create", operationVersion: 1, house: "home", agent: "alice", incarnation: "life",
        connection, accountId: "", account: "me", policy: "approval", durable: false, keyNamespace, idempotencyKey: `key-${made}`, requestHash: "hash", params: {}, fingerprint: "",
        state: "preparing", cards: [], run: service.run, createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 600_000, data: {},
      }, { authorize: () => {}, execute: async () => ({}) });
      expect(service.ask(id)).toBe(true);
      return id;
    };
    for (const connector of connectors) {
      const kind = connector.provider;
      // Its connection, as its store keeps it (seeded after the reload: nothing is started for it).
      // Each as Household 0.22 keeps it (fail-closed with the mark); alice bound in Household's records.
      const entry = (id: string, auth: string) => ({ ...V021_ENTRIES[kind], id, house: "home", auth, token: "t", ...failClosedBinding(LEGACY_CONNECTOR_LISTS.get(kind)!) });
      store.set(`house.connectors.${kind}.v1`, JSON.stringify([entry(`${kind}-1`, "auth-1"), entry(`${kind}-2`, "auth-2")]));
      for (const id of [`${kind}-1`, `${kind}-2`]) base.bindings.choose(kind, "home", id, { account: "me", names: ["alice"], writePolicy: "disabled" });
      const gone = [waiting(kind, `${kind}-1`), ...(kind === "mail" ? [waiting(kind, `${kind}-1`, "smtp")] : [])];
      const other = waiting(kind, `${kind}-2`);
      const response = await connector.routes(new Request(`http://127.0.0.1/api/houses/home/connectors/${kind}/${kind}-1`, { method: "DELETE" }));
      expect([kind, response?.status]).toEqual([kind, 200]);
      for (const id of gone) {
        const record = store.approvals.get(id)!;
        const what = record.keyNamespace === "smtp" ? "this email was cancelled; nothing was sent" : "this change was cancelled; nothing was done";
        expect([kind, record.state, record.detail, record.data.cause]).toEqual([kind, "cancelled", `its ${labels[kind]} account was disconnected, so ${what}.`, true]);
      }
      expect([kind, store.approvals.get(other)!.state]).toEqual([kind, "pending"]);
      service.cancel(other, "done with it");
    }
  } finally {
    for (const connector of connectors) connector.stop();
    fetched.mockRestore();
  }
});

test("the start's check of a change from before: its connection gone cancels it, naming its connector; a connector not working can't tell, so it waits on", () => {
  const base = options(false);
  const health = new ProviderHealth();
  const connectors = buildConnectors({ ...base, health });
  try {
    for (const connector of connectors) connector.setHouses([HOUSE]);
    base.store.set("house.connectors.mail.v1", JSON.stringify([{ ...V021_ENTRIES.mail, id: "mail-1", house: "home" }]));
    const record = (connection: string) => ({ provider: "connector:mail", house: "home", connection, keyNamespace: "writes" as const });
    expect(connectionGone(connectors, record("mail-1"))).toBeUndefined();
    expect(connectionGone(connectors, record("mail-2"))).toBe("its email account was disconnected, so this change was cancelled; nothing was done.");
    expect(connectionGone(connectors, { provider: "connector:whatsapp", house: "home", connection: "x", keyNamespace: "writes" })).toBeUndefined();
    // An email: said as one, its connector in a sentence's words.
    expect(connectionGone(connectors, { provider: "connector:mail", house: "home", connection: "mail-9", keyNamespace: "smtp" })).toBe("its email account was disconnected, so this email was cancelled; nothing was sent.");
    // A Gmail send (a change's record whose card asks to send an email): said as an email, as its card does.
    const gmail = JSON.stringify({ preview: { kind: "message", what: "an email", to: "Ann", text: "Hi", shown: [] }, content: {} });
    // (Google is a plugin's kind: its connector, as core's frame makes it, sure the connection is gone.)
    const google = { provider: "google", label: "Google", connected: (_house: string, id: string) => id === "google-1" } as unknown as Connector;
    expect(connectionGone([...connectors, google], { provider: "connector:google", house: "home", connection: "google-2", keyNamespace: "writes", basis: gmail })).toBe("its Google account was disconnected, so this email was cancelled; nothing was sent.");
    health.degrade(connectorKey("mail"), "connector Email", "it could not be started");
    expect(connectionGone(connectors, record("mail-2"))).toBeUndefined();
  } finally { for (const connector of connectors) connector.stop(); }
});

test("the one access route: every kind takes its own edit through it; a narrowing stops the work under way; while a kind isn't working, bots and access can only be taken away", async () => {
  const base = options(true);
  const store = base.store as SqliteStore;
  const access = (connectors: readonly Connector[], kind: string, id: string, body: unknown) =>
    connectorAccessRoutes(connectors, base.bindings)(new Request(`http://127.0.0.1/api/houses/home/connectors/${kind}/${id}/access`, { method: "PATCH", body: JSON.stringify(body) }));
  // Every kind of the registry is reached through it, by its own edit (each refuses a connection it doesn't have).
  const all = buildConnectors(base);
  try {
    for (const connector of all) connector.setHouses([HOUSE]);
    for (const connector of all) await expect([connector.provider, await access(all, connector.provider, "nope", { pets: [] }).catch((error: Error) => error.message)]).toEqual([connector.provider, expect.stringMatching(/connection not found/i)]);
    expect(await access(all, "elsewhere", "x", { pets: [] })).toMatchObject({ status: 404 });
    expect(await access(all, "mail", "x", { pets: "alice" }).catch((error: Error) => error.message)).toBe("bots must be a list of this workspace's bot names");
  } finally { for (const connector of all) connector.stop(); }
  // A mailbox bound to alice with full access, its work under way; then narrowed through the route.
  store.set("house.connectors.mail.v1", JSON.stringify([{ ...V021_ENTRIES.mail, id: "g1", house: "home", ...failClosedBinding(LEGACY_CONNECTOR_LISTS.get("mail")!) }]));
  base.bindings.choose("mail", "home", "g1", { account: "me", names: ["alice"], writePolicy: "auto", fields: { sendPolicy: "auto", allowManage: true, revision: "r1" } });
  const mail = new MailConnectors(store, { files: base.files(), bindings: base.bindings });
  const health = new ProviderHealth();
  const kind: ConnectorKind = { provider: "mail", label: "Email", build: () => connector(mail, mailConnectorRoutes, mailConnectorTools, (service, house, id, pets, policy) => service.setAccess(house, id, pets, policy)) };
  const [only] = buildConnectors({ ...base, health }, [kind]);
  only!.setHouses([HOUSE]);
  const work = new AbortController();
  (mail as unknown as { active: Map<string, AbortController> }).active.set("g1", work);
  expect(await (await access([only!], "mail", "g1", { pets: ["alice"], writePolicy: "approval" }))!.json()).toMatchObject({ id: "g1", pets: ["alice"], writePolicy: "approval" });
  expect(work.signal.aborted).toBe(true);
  // Not working now: widening refused, nothing changed; narrowing goes to Household's records alone.
  health.degrade(connectorKey("mail"), "connector Email", "its store could not be read");
  expect(await access([only!], "mail", "g1", { pets: ["alice"], writePolicy: "auto" }).catch((error: Error) => error.message)).toBe("Email isn't working now, so only taking bots or access away is possible until it works");
  expect(base.bindings.policy("mail", "home", "g1")).toBe("approval");
  // A kind's own fields (Mail's) narrowed with it: a policy among them no wider than the access, its switches off at read only.
  store.connectorBindings.put({ ...store.connectorBindings.get("mail", "home", "g1")!, writePolicy: "auto", fields: { sendPolicy: "auto", allowManage: true, revision: "r1" } });
  await access([only!], "mail", "g1", { pets: ["alice"], writePolicy: "approval" });
  expect(base.bindings.fields("mail", "home", "g1")).toEqual({ sendPolicy: "approval", allowManage: true, revision: "r1" });
  expect(await (await access([only!], "mail", "g1", { pets: [], writePolicy: "disabled" }))!.json()).toEqual({ id: "g1", bots: [], access: "disabled", notWorking: true });
  expect([base.bindings.bots("mail", "home", "g1"), base.bindings.policy("mail", "home", "g1")]).toEqual([[], "disabled"]);
  expect(base.bindings.fields("mail", "home", "g1")).toEqual({ sendPolicy: "disabled", allowManage: false, revision: "r1" });
  only!.stop();
});

test("the access route over a stale view: a whole bot list from a page older than a change made since is refused, nothing changed; the summary's revision saves (Opus M2)", async () => {
  let bots = ["sibling", "helper"];
  let policy: ConnectorWritePolicy = "approval";
  let identity = "me";
  const summary = () => ({ kind: "mail", label: "Email", ready: true, connect: "form" as const, accounts: [{ id: "c1", account: identity, bots, access: policy, needsReconnect: false }] });
  const routes = Object.assign(async () => undefined, { summary });
  const found = { provider: "mail", label: "Email", routes, access: (_h: string, id: string, pets: string[], writePolicy?: ConnectorWritePolicy) => { bots = pets; policy = writePolicy ?? policy; return { id, bots }; } };
  const router = connectorAccessRoutes([found as never], {} as never);
  const patch = (body: unknown) => router(new Request("http://x/api/houses/work/connectors/mail/c1/access", { method: "PATCH", body: JSON.stringify(body) }));
  const shown = accessRevision("mail", "work", summary().accounts[0]!);
  // Another page takes helper off.
  expect((await patch({ pets: ["sibling"], accessRevision: shown }))!.status).toBe(200);
  // The first page, still showing both, changes the access only: refused, helper gets nothing back.
  await expect(patch({ pets: ["sibling", "helper"], writePolicy: "disabled", accessRevision: shown })).rejects.toThrow("This connection's bots or access changed since you looked");
  expect([bots, policy as string]).toEqual([["sibling"], "approval"]);
  expect((await patch({ pets: ["sibling"], writePolicy: "disabled", accessRevision: accessRevision("mail", "work", summary().accounts[0]!) }))!.status).toBe(200);
  expect(policy as string).toBe("disabled");
  // The same bots and access in another workspace or connection: another revision.
  expect(accessRevision("mail", "other", summary().accounts[0]!)).not.toBe(accessRevision("mail", "work", summary().accounts[0]!));
  // Bound to the account it was read for: another account under the same id (connected again as someone else) refuses.
  const before = accessRevision("mail", "work", summary().accounts[0]!);
  identity = "someone else";
  await expect(patch({ pets: ["sibling", "helper"], accessRevision: before })).rejects.toThrow("changed since you looked");
  expect(bots).toEqual(["sibling"]);
  expect((await patch({ pets: [] }))!.status).toBe(200); // an older client, no revision: as before
});
