import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { channelScope, CredentialTimes, describeCredential, GeneratedTokens, keyCredentialKind, keyScope, secretScope } from "../../src/app/credentials";
import { credentialLength, credentialWords } from "../../src/core/credentials";
import { houseInboxSchema, inboxTarget, inboxUrlUnits, inboxUrlView, keepInboxCredentials, sourceCredentials, withoutCredentials } from "../../src/core/house-inboxes";
import type { Household } from "../../src/core/household";
import type { ChannelKindSpec } from "../../src/core/channels";
import { SqliteStore } from "../../src/infra/sqlite-store";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

test("a stored value described: a known token by its last four, length bucket and fingerprint; anything else, or a short one, by its length alone", () => {
  const key = "sk-ant-oat01-described-0123456789wxyz";
  expect(keyCredentialKind(key)).toBe("token");
  expect(keyCredentialKind("claude-signin:org-1")).toBe("opaque"); // a sign-in's marker
  expect(describeCredential(key, "token")).toEqual({ last4: "wxyz", length: "32–63", fingerprint: sha(key).slice(0, 8) });
  expect(describeCredential("x".repeat(15), "token")).toEqual({ last4: null, length: "under 16", fingerprint: null });
  expect(describeCredential("x".repeat(16), "token")).toMatchObject({ last4: "xxxx", length: "16–31" });
  // A secret, a password, a header's value: never the four nor a fingerprint, however long.
  expect(describeCredential("correct horse battery staple", "opaque")).toEqual({ last4: null, length: "16–31", fingerprint: null });
  expect(describeCredential("ghp_" + "a".repeat(36), "opaque")).toEqual({ last4: null, length: "32–63", fingerprint: null });
  expect([0, 15, 16, 31, 32, 63, 64, 127, 128, 5000].map(credentialLength)).toEqual(["under 16", "under 16", "16–31", "16–31", "32–63", "32–63", "64–127", "64–127", "128 or more", "128 or more"]);
  expect(credentialWords(describeCredential(key, "token"))).toBe(`…wxyz · 32–63 characters · sha256 ${sha(key).slice(0, 8)}`);
  expect(credentialWords(describeCredential("short", "token"))).toBe("under 16 characters");
});

test("credential times: none for what was there at the first look; added and replaced as later looks see them; a removed one starts over", () => {
  const store = new SqliteStore(":memory:");
  let now = 1000;
  const times = new CredentialTimes(store, new Uint8Array(32).fill(7), knownChannelKinds, () => now);
  const household = (keys: [string, string][], secrets: [string, string][] = []) =>
    ({ keys: keys.map(([name, value]) => ({ name, provider: "anthropic", value })), houses: [{ name: "work", channels: [], secrets: secrets.map(([name, value]) => ({ name, value })) }] }) as unknown as Household;
  times.observe(household([["claude", "a"]], [["github", "g"]]));
  expect(times.of(keyScope("claude"))).toEqual({ createdAt: null, updatedAt: null }); // before Household kept times
  now = 2000;
  times.observe(household([["claude", "a"], ["api", "b"]], [["github", "g"]]));
  expect(times.of(keyScope("api"))).toEqual({ createdAt: 2000, updatedAt: 2000 });
  now = 3000;
  times.observe(household([["claude", "a2"], ["api", "b"]], [["github", "g2"]]));
  expect(times.of(keyScope("claude"))).toEqual({ createdAt: null, updatedAt: 3000 });
  expect(times.of(secretScope("work", "github"))).toEqual({ createdAt: null, updatedAt: 3000 });
  expect(times.of(keyScope("api"))).toEqual({ createdAt: 2000, updatedAt: 2000 });
  now = 4000;
  times.observe(household([["api", "b"]]));
  now = 5000;
  times.observe(household([["api", "b"], ["claude", "a"]]));
  expect(times.of(keyScope("claude"))).toEqual({ createdAt: 5000, updatedAt: 5000 });
  // Only an HMAC of each value, keyed with this install's own key, is kept: never the value, nor its plain hash.
  const kept = store.get("credentials.times")!;
  expect(kept).not.toContain("\"b\"");
  expect(kept).not.toContain(sha("b").slice(0, 16));
  expect(kept).toContain(createHmac("sha256", new Uint8Array(32).fill(7)).update("b").digest("hex").slice(0, 16));
  // A record that cannot be read starts over as the first look did: no times made up.
  store.set("credentials.times", "{not json");
  times.observe(household([["api", "b"]]));
  expect(times.of(keyScope("api"))).toEqual({ createdAt: null, updatedAt: null });
});

const BOT = `5555:${"E".repeat(35)}`;
const parse = (source: object) => houseInboxSchema.parse({ name: "in", title: "In", channel: "1", pets: [], source }).source;
const imap = parse({ kind: "imap", host: "imap.example.com", port: 993, username: "me@example.com", password: "mail-password" });
const feed = parse({ kind: "http", url: "https://example.com/events", headers: { Authorization: "Bearer feed-token", Accept: "application/json" } });
const bot = parse({ kind: "telegram-bot", token: BOT });
const form = (source: Record<string, unknown>) => ({ name: "in", source });
const sourceOf = (raw: unknown) => (raw as { source: unknown }).source;

test("an inbox's credentials go out empty, each described by where it is", () => {
  expect(withoutCredentials(imap)).toMatchObject({ host: "imap.example.com", username: "me@example.com", password: "" });
  expect(withoutCredentials(feed)).toMatchObject({ url: "https://example.com/…", headers: { Authorization: "", Accept: "" } });
  expect(withoutCredentials(bot)).toEqual({ kind: "telegram-bot", token: "" });
  expect(sourceCredentials(imap)).toEqual([{ at: "password", value: "mail-password", token: false }]);
  expect(sourceCredentials(feed).map(({ at }) => at)).toEqual(["header Authorization", "header Accept"]);
  expect(sourceCredentials(bot)).toEqual([{ at: "token", value: BOT, token: true }]);
});

test("an inbox form's empty credentials are the saved ones, only to where those went", () => {
  // Kept: the same mailbox, the same origin, a bot token (it only goes to Telegram).
  expect(sourceOf(keepInboxCredentials(form({ ...imap, password: "" }), imap))).toMatchObject({ password: "mail-password" });
  expect(sourceOf(keepInboxCredentials(form({ ...feed, url: "https://example.com/other", headers: { Authorization: "", Accept: "text/plain" } }), feed))).toMatchObject({ headers: { Authorization: "Bearer feed-token", Accept: "text/plain" } });
  expect(sourceOf(keepInboxCredentials(form({ kind: "telegram-bot", token: "" }), bot))).toEqual(bot);
  // A new value replaces the saved one.
  expect(sourceOf(keepInboxCredentials(form({ ...imap, password: "new" }), imap))).toMatchObject({ password: "new" });
  // Another server, port or user, or another origin: asked again, never carried off.
  const pem = "-----BEGIN CERTIFICATE-----\nTUlJQ2xvb2thbGlrZQ==\n-----END CERTIFICATE-----";
  for (const changed of [{ host: "evil.example.net" }, { port: 143 }, { username: "else@example.com" }, { security: "starttls" }, { tlsCertificate: pem }]) {
    expect(() => keepInboxCredentials(form({ ...imap, ...changed, password: "" }), imap)).toThrow("Enter the password again");
  }
  expect(() => keepInboxCredentials(form({ ...feed, url: "https://evil.example.net/events", headers: { Authorization: "" } }), feed)).toThrow("Enter the value of header Authorization again");
  // Another kind, or no saved inbox: nothing is filled in.
  expect(sourceOf(keepInboxCredentials(form({ kind: "pop3", host: "imap.example.com", port: 993, username: "me@example.com", password: "" }), imap))).toMatchObject({ password: "" });
  expect(sourceOf(keepInboxCredentials(form({ ...imap, password: "" }), undefined))).toMatchObject({ password: "" });
});

test("an inbox's kept credential is resolved under the config's lock, against the inbox as saved then: a stale edit never restores a rotated one", async () => {
  const { ConfigStore } = await import("../../src/infra/config-store");
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tempDir } = await import("../helpers");
  const { CONFIG_VERSION } = await import("../../src/infra/config-migrations");
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, `version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-private, chat: "100", token: "4242:${"A".repeat(35)}", pets: []}\n`);
  const config = new ConfigStore(path, knownChannelKinds, []);
  const inbox = (password: string) => houseInboxSchema.parse({ name: "mail", title: "Mail", channel: "100", pets: [], source: { kind: "imap", host: "imap.example.com", port: 993, username: "me@example.com", password } });
  await config.putInbox("work", inbox("old-password"), true);
  // The owner rotates it while holding the config's lock; an edit made from a form opened before (its password left
  // empty) is queued behind that lock before the rotation is written, so it can only read the config after it.
  const { readFileSync } = await import("node:fs");
  const { withFileLock } = await import("../../src/infra/file-lock");
  const seen: string[] = [];
  let edit: Promise<unknown> | undefined;
  await withFileLock(path, async () => {
    edit = config.putInbox("work", { name: "mail", resolve: (saved) => {
      seen.push(saved && "password" in saved.source ? saved.source.password : "");
      return houseInboxSchema.parse(keepInboxCredentials({ ...inbox("x"), title: "Renamed", source: { ...inbox("x").source, password: "" } }, saved?.source));
    } });
    await Bun.sleep(30); // the edit is waiting on the lock now; nothing it does can run before the release below
    expect(seen).toEqual([]);
    writeFileSync(path, readFileSync(path, "utf8").replace("old-password", "rotated-password"));
  });
  await edit;
  expect(seen).toEqual(["rotated-password"]);
  expect((await config.load()).houses[0]!.inboxes![0]).toMatchObject({ title: "Renamed", source: { password: "rotated-password" } });
});

test("an inbox's URL is shown by its structure: host only, every path segment and query value hidden, token-shaped or not; given back as shown it keeps them", () => {
  const HOOK = "https://hooks.example.com/v1/abcdefghijklmnopqrstuvwxyz012345/feed?token=query-secret&page";
  const hook = parse({ kind: "http", url: HOOK, headers: {} });
  const shown = inboxUrlView(HOOK);
  expect(shown).toEqual({ url: "https://hooks.example.com/…/…/…?token=…&…", target: "hooks.example.com/…/…/…", hidden: true });
  // A credential that looks like nothing in particular is hidden all the same.
  expect(inboxUrlView("https://example.com/feeds/alice-private-feed-2024/rss")).toMatchObject({ url: "https://example.com/…/…/…", hidden: true });
  expect(inboxUrlView("https://example.com/")).toEqual({ url: "https://example.com/", target: "example.com", hidden: false });
  // What a source's answer may echo is masked by units with their delimiters, never word by word.
  const units = inboxUrlUnits("https://u:pw@example.com/feeds/alice-private-feed-2024/rss?k=ab&key=s%20cret");
  const all = [...units.values, ...units.bounded.map(({ unit }) => unit)];
  for (const unit of ["https://u:pw@example.com/feeds/alice-private-feed-2024/rss?k=ab&key=s%20cret", "u:pw@example.com/feeds/alice-private-feed-2024/rss?k=ab&key=s%20cret", "example.com/feeds/alice-private-feed-2024/rss?k=ab&key=s%20cret", "/feeds/alice-private-feed-2024/rss?k=ab&key=s%20cret", "?k=ab&key=s%20cret", "k=ab", "key=s cret", "u:pw@", "alice-private-feed-2024"]) expect(all).toContain(unit);
  for (const word of ["feeds", "rss", "u", "pw", "ab"]) expect(all).not.toContain(word); // `ab`: too plain to go anywhere (its pair does)
  // The owner's admin names it by the same projection: its host, the path's parts as `…`.
  expect(inboxTarget({ kind: "rss", url: "https://example.com/feeds/alice-private-feed-2024/rss" })).toBe("example.com/…/…/…");
  expect(withoutCredentials(hook)).toMatchObject({ url: shown.url });
  // Given back as shown: the saved URL, hidden parts and all.
  expect(sourceOf(keepInboxCredentials(form({ kind: "http", url: shown.url, headers: {} }), hook))).toMatchObject({ url: HOOK });
  // Changed yet still hiding parts: asked again; a whole new URL is taken as typed.
  expect(() => keepInboxCredentials(form({ kind: "http", url: "https://evil.example.net/…/…/…?token=…&…", headers: {} }), hook)).toThrow("Enter the URL again");
  expect(() => keepInboxCredentials(form({ kind: "http", url: "https://hooks.example.com/…/…?token=…&…", headers: {} }), hook)).toThrow("Enter the URL again");
  expect(sourceOf(keepInboxCredentials(form({ kind: "http", url: "https://hooks.example.com/v2/new", headers: {} }), hook))).toMatchObject({ url: "https://hooks.example.com/v2/new" });
});

test("a saved generated token keeps its provenance however many drafts follow; a pending one lasts a day; a channel removed takes its mark", () => {
  const store = new SqliteStore(":memory:");
  let now = 0;
  const tokens = new GeneratedTokens(store, new Uint8Array(32).fill(9), knownChannelKinds, () => now);
  const household = (token: string | undefined) => ({ houses: [{ name: "work", channels: token ? [{ kind: "http-endpoint", chat: "homepod", token }] : [] }] }) as unknown as Household;
  const scope = channelScope("work", "homepod", "token");
  const saved = tokens.mint();
  tokens.observe(household(saved)); // the channel saves it
  expect(tokens.generated(scope, saved)).toBe(true);
  for (let i = 0; i < 500; i++) tokens.mint(); // drafts generated and never saved
  tokens.observe(household(saved));
  expect(tokens.generated(scope, saved)).toBe(true);
  // A token typed by hand, or one whose pending mark ran out, is no generated one.
  expect(tokens.generated(scope, "typed-by-hand-0123456789")).toBe(false);
  const late = tokens.mint();
  now += 25 * 3600_000;
  tokens.observe(household(late));
  expect(tokens.generated(scope, late)).toBe(false);
  // The channel removed: its mark goes; the same token saved again later counts as typed.
  tokens.observe(household(saved));
  tokens.observe(household(undefined));
  expect(JSON.parse(store.get("credentials.generated.v2")!).saved).toEqual({});
  tokens.observe(household(saved));
  expect(tokens.generated(scope, saved)).toBe(false);
});

test("a secret field of a kind core has never heard of, kept in its channel's fields, gets its times and its generated mark like a token", () => {
  const spec: ChannelKindSpec = { kind: "pager-hook", platform: "pager", audience: "private", label: "Pager", description: "", chat: { key: "chat", label: "Hook" },
    fields: [{ key: "token", label: "Token", secret: true }, { key: "signingKey", label: "Signing key", secret: true }, { key: "region", label: "Region" }] };
  const kinds = () => new Map([...knownChannelKinds(), ["pager-hook", spec]]);
  const store = new SqliteStore(":memory:");
  let now = 1000;
  const times = new CredentialTimes(store, new Uint8Array(32).fill(7), kinds, () => now);
  const tokens = new GeneratedTokens(store, new Uint8Array(32).fill(9), kinds, () => now);
  const household = (signingKey?: string) => ({ keys: [], houses: [{ name: "work", channels: [{ kind: "pager-hook", chat: "door", token: "pager-token-0123456789", fields: { region: "eu", ...(signingKey ? { signingKey } : {}) } }] }] }) as unknown as Household;
  const scope = channelScope("work", "door", "signingKey");
  times.observe(household());
  now = 2000;
  const minted = tokens.mint();
  times.observe(household(minted));
  tokens.observe(household(minted));
  expect(times.of(scope)).toEqual({ createdAt: 2000, updatedAt: 2000 });
  expect(tokens.generated(scope, minted)).toBe(true);
  // A field not marked secret is no credential.
  expect(times.of(channelScope("work", "door", "region"))).toEqual({ createdAt: null, updatedAt: null });
  expect(store.get("credentials.times")!).not.toContain("region");
});
