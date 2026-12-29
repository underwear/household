import { expect, test } from "bun:test";
import { FeatureRegistry, featureEnabled, HOUSE_FEATURES, houseFeatures, NEW_WORKSPACE_FEATURES, inboxesSwitch, KEPT_SWITCHES, previewSettings, previewSettingsSchema, previewSwitch } from "../../src/core/house-features";

test("feature defaults keep previews off", () => {
  expect(houseFeatures({})).toEqual({ sideworkers: true, scouts: false });
  expect(inboxesSwitch({})).toBe(false);
  expect(previewSwitch({})).toBe(false);
  expect(previewSettings({})).toEqual({ bindAddress: "127.0.0.1", publicHost: "127.0.0.1" });
});

test("a workspace that sets no switch reads them as it always has (sideworkers on, scouts off); one Household makes is written with both off", () => {
  // As v0.27.0 read them: a workspace from before, or typed into household.yaml, is never rewritten for this.
  for (const house of [{}, { features: {} }, { features: { inboxes: true } }] as { features?: Record<string, boolean> }[]) expect(houseFeatures(house)).toEqual({ sideworkers: true, scouts: false });
  expect(houseFeatures({ features: { sideworkers: false } })).toEqual({ sideworkers: false, scouts: false });
  expect(NEW_WORKSPACE_FEATURES).toEqual({ scouts: false, sideworkers: false });
  expect(houseFeatures({ features: { ...NEW_WORKSPACE_FEATURES } })).toEqual({ sideworkers: false, scouts: false });
});

test("a workspace feature is on for a bot configured in a workspace that has it on, never for a helper or an unknown name", () => {
  const houses = [
    { name: "work", features: { scouts: true }, pets: [{ name: "sibling" }, { name: "sw-one", sideworker: { parent: "sibling" } }, { name: "run-1", scout: { parent: "sibling" } }] },
    { name: "home", pets: [{ name: "cat" }] },
  ];
  const on = (house: string, pet: string, feature: "scouts" | "sideworkers") => featureEnabled(houses, { house, pet }, feature);
  expect([on("work", "sibling", "scouts"), on("work", "sibling", "sideworkers")]).toEqual([true, true]);
  expect([on("work", "sw-one", "scouts"), on("work", "run-1", "scouts"), on("work", "ghost", "scouts"), on("other", "sibling", "scouts")]).toEqual([false, false, false, false]);
  // Its own workspace's switches: the default where it has none, never another's.
  expect([on("home", "cat", "scouts"), on("home", "cat", "sideworkers"), on("work", "cat", "sideworkers")]).toEqual([false, true, false]);
  expect(featureEnabled(undefined, { house: "work", pet: "sibling" }, "scouts")).toBe(false);
});

test("the features registry: Household's own in the owner's order, then the plugins' on; a contributed name of Household's own is not taken", () => {
  let contributed = [{ name: "notes", label: "Notes", description: "Bots keep notes.", default: true, plugin: "notes" }, { name: "scouts", label: "Fake", description: "x", default: true, plugin: "fake" }];
  const registry = new FeatureRegistry(() => contributed);
  expect(registry.names()).toEqual(["sideworkers", "scouts", "notes", "preview", "inboxes"]);
  expect(registry.list().find((feature) => feature.name === "scouts")).toEqual({ name: "scouts", label: "Scouts", description: HOUSE_FEATURES.scouts.description, default: false });
  expect(new Set(new FeatureRegistry().names())).toEqual(new Set([...Object.keys(HOUSE_FEATURES), ...Object.keys(KEPT_SWITCHES)]));
  expect(registry.switches({ features: { scouts: true } })).toEqual({ ...houseFeatures({ features: { scouts: true } }), notes: true, preview: false, inboxes: false });
  expect(registry.switches({ features: { notes: false } })).toMatchObject({ notes: false });
  expect(registry.unknown({ features: { notes: true, teleport: true } })).toEqual(["teleport"]);
  expect(registry.settingsSchema().safeParse({ features: { notes: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }).success).toBe(true);
  // Its plugin off: the name is no switch, its value in a config one this build does not have.
  contributed = [];
  expect(registry.has("notes")).toBe(false);
  expect(registry.unknown({ features: { notes: true } })).toEqual(["notes"]);
  expect(registry.settingsSchema().safeParse({ features: { notes: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }).success).toBe(false);
});

test("a plugin's switch is on for every agent of its workspace (M3); Household's own keep the bot-only rule", () => {
  const registry = new FeatureRegistry(() => [{ name: "notes", label: "Notes", description: "Bots keep notes.", default: true, plugin: "notes" }]);
  const houses: Parameters<FeatureRegistry["enabled"]>[0] = [
    { name: "work", features: { scouts: true }, pets: [{ name: "sibling" }, { name: "sw-one", sideworker: { parent: "sibling" } }, { name: "run-1", scout: { parent: "sibling" } }] },
    { name: "home", features: { notes: false }, pets: [{ name: "cat" }, { name: "cat-w", sideworker: { parent: "cat" } }] },
  ];
  const on = (house: string, pet: string, feature: string) => registry.enabled(houses, { house, pet }, feature);
  expect([on("work", "sibling", "notes"), on("work", "sw-one", "notes"), on("work", "run-1", "notes")]).toEqual([true, true, true]);
  expect([on("work", "sibling", "scouts"), on("work", "sw-one", "scouts"), on("work", "run-1", "scouts")]).toEqual([true, false, false]);
  expect([on("home", "cat", "notes"), on("home", "cat-w", "notes")]).toEqual([false, false]); // switched off there
  expect([on("work", "ghost", "notes"), on("other", "sibling", "notes"), on("work", "sibling", "teleport")]).toEqual([false, false, false]);
  expect(registry.enabled(undefined, { house: "work", pet: "sibling" }, "notes")).toBe(false);
  expect(new FeatureRegistry().enabled(houses, { house: "work", pet: "sibling" }, "notes")).toBe(false); // its plugin off
});

test("D-71: a switch a plugin keeps from before (httpChannels) keeps the bot-only rule, as Household's own; the plugin's own switch does not", () => {
  // As the HTTP channel plugin contributes it (`PluginHost.switches`): kept, so bots only; beside a plugin's own switch.
  const registry = new FeatureRegistry(() => [
    { name: "httpChannels", label: "HTTP channels (beta)", description: "Endpoints.", default: false, plugin: "http-channel", botsOnly: true },
    { name: "notes", label: "Notes", description: "Bots keep notes.", default: true, plugin: "notes" },
  ]);
  const houses: Parameters<FeatureRegistry["enabled"]>[0] = [
    { name: "work", features: { httpChannels: true }, pets: [{ name: "sibling" }, { name: "sw-one", sideworker: { parent: "sibling" } }, { name: "run-1", scout: { parent: "sibling" } }] },
    { name: "home", pets: [{ name: "cat" }] },
  ];
  const on = (house: string, pet: string, feature: string) => registry.enabled(houses, { house, pet }, feature);
  expect([on("work", "sibling", "httpChannels"), on("work", "sw-one", "httpChannels"), on("work", "run-1", "httpChannels")]).toEqual([true, false, false]);
  expect([on("work", "sibling", "notes"), on("work", "sw-one", "notes"), on("work", "run-1", "notes")]).toEqual([true, true, true]);
  expect(on("home", "cat", "httpChannels")).toBe(false); // its default: off
  expect(registry.switches({ features: { httpChannels: true } })).toMatchObject({ httpChannels: true, notes: true });
  expect(registry.list().find((feature) => feature.name === "httpChannels")).toMatchObject({ plugin: "http-channel", botsOnly: true });
});

test("preview owner addresses cannot contain URLs, ports, credentials or paths", () => {
  for (const value of ["http://localhost", "localhost:8780", "user@localhost", "localhost/path", "localhost?x=y", ":::garbage", "0.0.0.0", "::"]) {
    expect(previewSettingsSchema.safeParse({ bindAddress: "127.0.0.1", publicHost: value }).success).toBe(false);
  }
  expect(previewSettingsSchema.safeParse({ bindAddress: "localhost", publicHost: "localhost" }).success).toBe(false);
  expect(previewSettingsSchema.safeParse({ bindAddress: "::", publicHost: "::1" }).success).toBe(true);
  expect(previewSettingsSchema.safeParse({ bindAddress: "0.0.0.0", publicHost: "preview.example.com" }).success).toBe(true);
});

test("an inbox's queued event is still for a bot only while the inbox runs with it subscribed and not quiet", async () => {
  const { inboxStillFor } = await import("../../src/core/house-inboxes");
  const inbox = { name: "cve", enabled: true, pets: ["zd"], quiet: [] as string[] } as never;
  const house = (over: object = {}, features = { inboxes: true }) => ({ features, inboxes: [{ ...(inbox as object), ...over }] }) as never;
  const ref = "house-inbox:cve:abc:zd";
  expect(inboxStillFor(house(), "zd", ref)).toBe(true);
  expect(inboxStillFor(house({ pets: [] }), "zd", ref)).toBe(false);       // unsubscribed
  expect(inboxStillFor(house({ quiet: ["zd"] }), "zd", ref)).toBe(false);  // quiet: history only
  expect(inboxStillFor(house({ enabled: false }), "zd", ref)).toBe(false); // paused
  expect(inboxStillFor(house({ name: "other" }), "zd", ref)).toBe(false);  // removed
  expect(inboxStillFor(house({}, { inboxes: false }), "zd", ref)).toBe(false); // the feature off
  expect(inboxStillFor(house({}, {} as { inboxes: boolean }), "zd", ref)).toBe(false); // the switch's legacy default: off
  expect(inboxStillFor(house({ pets: [] }), "zd", "something-else")).toBe(true); // not an inbox's to judge
  expect(inboxStillFor(house({ pets: [] }), "zd", undefined)).toBe(true);
  expect(inboxStillFor(house({ pets: [] }), "zd", "house-inbox:cve:poller-status:1f2e:failed:zd")).toBe(false); // a poller's own notice
  expect(inboxStillFor(house(), "zd", "house-inbox:cve:poller-status:1f2e:failed:zd")).toBe(true);
});

test("core reads the inboxes switch itself (n3): as household.yaml sets it, off by default, an own name only", () => {
  expect([inboxesSwitch({}), inboxesSwitch({ features: {} }), inboxesSwitch({ features: { inboxes: true } }), inboxesSwitch({ features: { inboxes: false } })]).toEqual([false, false, true, false]);
  expect(inboxesSwitch({ features: Object.create({ inboxes: true }) as Record<string, boolean> })).toBe(false);
  expect(inboxesSwitch({ features: { scouts: true, httpChannels: true } })).toBe(false);
});

test("what an inbox watches, as its owner's admin shows it: its host with the path's parts as `…`, a mailbox's user at its host, a bot by its id; its default name says none of it", async () => {
  const { inboxTarget, defaultInboxTitle, namesAddress } = await import("../../src/core/house-inboxes");
  expect(inboxTarget({ kind: "health", url: "https://user:pw@api.example.com/health?token=t#f" })).toBe("api.example.com/…");
  expect(inboxTarget({ kind: "rss", url: "https://cve.now/" })).toBe("cve.now");
  expect(inboxTarget({ kind: "imap", host: "imap.example.com", username: "me@example.com" })).toBe("me@example.com on imap.example.com");
  expect(inboxTarget({ kind: "telegram-bot", token: "123456:AAHsecret" })).toBe("bot 123456");
  expect(inboxTarget({ kind: "rss", url: "not a url" })).toBeUndefined();
  expect(inboxTarget({ kind: "health", url: "https://status.example.com/api/v1/health" })).toBe("status.example.com/…/…/…"); // ordinary words hidden too: structure, not a guess
  // A default name is the kind and a number: never what it watches.
  expect(defaultInboxTitle("health")).toBe("Health check 1");
  expect(defaultInboxTitle("imap", ["Mailbox 1"])).toBe("Mailbox 2");
  expect(defaultInboxTitle("telegram-bot")).toBe("Bot updates 1");
  // A name that carries the address (its host, its path) is one bots would read it from.
  const source = { kind: "health" as const, url: "https://api.example.com/v1/health", headers: {}, timeoutMs: 1000, failures: 1, expectedStatus: 200 };
  for (const title of ["Health check · api.example.com/v1/health", "API (api.example.com)", "ping /v1/health"]) expect(namesAddress(title, source)).toBe(true);
  for (const title of ["Health check 1", "API health", "v1"]) expect(namesAddress(title, source)).toBe(false);
  expect(namesAddress("Mail at imap.example.com", { kind: "imap", host: "imap.example.com", port: 993, username: "me", password: "p", mailbox: "INBOX" })).toBe(true);
  // A mailbox's user too, word by word; an id the same as a name.
  const mailbox = { kind: "imap" as const, host: "mail.example.org", port: 993, username: "alice.doe@corp.example", password: "p", mailbox: "INBOX" };
  for (const text of ["Alice.Doe@corp.example mail", "imap-alice-doe-corp-example-1a2b3c", "rss-atom-api-example-com-v1-health-1a2b3c"]) expect([text, namesAddress(text, text.startsWith("rss") ? source : mailbox)]).toEqual([text, true]);
  for (const text of ["Home mail", "Alice's mail", "health-check-1-1a2b3c"]) expect([text, namesAddress(text, text.startsWith("health") ? source : { ...mailbox, username: "me" })]).toEqual([text, false]);
  // A bare user name is someone's name, not their address.
  for (const text of ["Alice mail", "alice-mail-1a2b3c"]) expect(namesAddress(text, { ...mailbox, username: "alice" })).toBe(false);
  expect(namesAddress("alice@corp.example inbox", { ...mailbox, username: "alice@corp.example" })).toBe(true);
});

test("a switch core keeps reading though a plugin brings it (preview): the plugin's while it is on; listed, writable and read by core while it is off, said so", () => {
  const brought = { name: "preview", label: "HTTP previews", description: "The plugin's words.", default: false, plugin: "preview", botsOnly: true as const };
  let contributed: typeof brought[] = [brought];
  let owner: { id: string; label: string; failed?: true } | undefined;
  const registry = new FeatureRegistry(() => contributed, (name) => (name === "preview" ? owner : undefined));
  expect(registry.list().find((feature) => feature.name === "preview")).toEqual({ ...brought, kept: true });
  // Its plugin off: core's words, the plugin named, a bot's only as before, still writable and still read.
  contributed = []; owner = { id: "preview", label: "HTTP previews" };
  expect(registry.list().find((feature) => feature.name === "preview")).toEqual({ name: "preview", label: KEPT_SWITCHES.preview.label, description: KEPT_SWITCHES.preview.description, default: false, botsOnly: true, kept: true, plugin: "preview", off: "plugin HTTP previews is off" });
  expect(registry.settingsSchema().safeParse({ features: { preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }).success).toBe(true);
  expect(registry.switches({ features: { preview: true } })).toMatchObject({ preview: true });
  expect(registry.unknown({ features: { preview: true } })).toEqual([]);
  owner = { id: "preview", label: "HTTP previews", failed: true };
  expect(registry.list().find((feature) => feature.name === "preview")?.off).toBe("plugin HTTP previews is not working");
  // Core's fixed reader, with the legacy default: off unless the workspace says otherwise.
  expect([previewSwitch({}), previewSwitch({ features: { preview: true } }), previewSwitch({ features: { preview: false } })]).toEqual([false, true, false]);
});

test("a switch core keeps reading keeps core's legacy default whoever brings it: a plugin describing another can't show an unset workspace a state core does not read", () => {
  const registry = new FeatureRegistry(() => [{ name: "preview", label: "HTTP previews", description: "An override's words.", default: true, plugin: "preview", botsOnly: true }]);
  expect(registry.list().find((feature) => feature.name === "preview")).toMatchObject({ default: false, description: "An override's words." });
  expect(registry.switches({}).preview).toBe(previewSwitch({}));
  expect(registry.switches({ features: { preview: true } }).preview).toBe(true);
});
