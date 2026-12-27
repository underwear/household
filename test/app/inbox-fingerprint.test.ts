import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { inboxFingerprint } from "../../src/app/house-inboxes";
import { houseInboxSchema, pollSourceSchema, sourceCredentials, withoutCredentials, type PollSource } from "../../src/core/house-inboxes";
import { KNOWN_INBOX_KINDS, knownInboxKind, credentialEntries, describedInboxProblem, fingerprintInput } from "../../src/core/inbox-kinds";

/*
 * Core's fingerprint of an inbox's source (p5-design.md §3.7 a, M8): declared per kind in two closed forms, and byte for
 * byte what Household computed before kinds were described (`sourceIdentity`, copied here as it was), for every kind of
 * today: an inbox's state (`house.inboxes.v1.<house>/<name>`) resets on a source change exactly when it did before.
 */

/** Household's fingerprint before P5.5, verbatim (app/house-inboxes.ts `sourceIdentity`). */
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const before = (source: PollSource) => {
  if (source.kind === "telegram-bot") return hash({ kind: source.kind, bot: source.token.split(":")[0] });
  const { password: _p, headers: _h, security: _s, tlsCertificate: _t, ...identity } = source as PollSource & { password?: string; headers?: Record<string, string>; security?: string; tlsCertificate?: string };
  return hash(identity);
};

const PEM = "-----BEGIN CERTIFICATE-----\nYmFk\n-----END CERTIFICATE-----";
/** One source of every kind, each field set (its credentials and TLS settings included), as household.yaml would hold it. */
const FIXTURES: Record<string, unknown> = {
  "telegram-bot": { kind: "telegram-bot", token: `12345:${"A".repeat(35)}` },
  rss: { kind: "rss", url: "https://example.com/feeds/a8f3k2m9/rss?key=s3cret", headers: { Authorization: "Bearer feed-token", Accept: "application/rss+xml" } },
  health: { kind: "health", url: "https://status.example.com/health", headers: { "X-Api-Key": "k-123456" }, timeoutMs: 5000, failures: 2, expectedStatus: 204 },
  "json-watch": { kind: "json-watch", url: "https://api.example.com/state", headers: {}, pointers: ["/a", "/b/0"] },
  http: { kind: "http", url: "https://hooks.example.com/events", headers: { Authorization: "Bearer h" } },
  grafana: { kind: "grafana", url: "https://grafana.example.com", headers: { Authorization: "Bearer g" } },
  datadog: { kind: "datadog", url: "https://api.datadoghq.com", headers: { "DD-API-KEY": "dd-api-key-1234", "DD-APPLICATION-KEY": "dd-app-key-5678" }, monitor: "4242" },
  imap: { kind: "imap", host: "imap.example.com", port: 993, username: "me@example.com", password: "mail-password", security: "starttls", tlsCertificate: PEM, mailbox: "Alerts" },
  pop3: { kind: "pop3", host: "127.0.0.1", port: 1110, username: "me", password: "pw", security: "tls" },
};
/** Their fingerprints, pinned: a change to a kind's identity shows here first (it would reset every such inbox's state). */
const PINNED: Record<string, string> = {
  "telegram-bot": "ee7a9bcd7060bfb7560027daa358c0cb648e4e2d3b80df4b09ee772117e6339f",
  rss: "ac09e5aab2dd07d9ccec2f6612de669d8c8465f4b3a06008bf372c0bda73374c",
  health: "4eba01559d9105c1fd7efe1a1a0afcd82ea8083fa1d615c2abaa2b5e81757a51",
  "json-watch": "a6db5995ad9e665202f31ce9a212026a5ee8c79804b44de0872b1e820c4cf406",
  http: "4c137acb70dd7caa6cfcbfbb44a90a744c89c6e437cf44553c91650ea02cc1e5",
  grafana: "bf6725d78d79f1fc8e31774f8b53e55aa9da2363ef4d3dafdbdd7421c35d7f2f",
  datadog: "7e11852e27e08033c30355867143d0482084bc51c518b14c629db97f7ba31ca2",
  imap: "8eafdfec91b8f102798a82914de90778a9adee563eb835605b608252cf701fd4",
  pop3: "6dca435b7e2a3d86292f070d6428756bbd064356079213ccfbbc5a03ca9c89db",
};

test("every kind of today is core-described, once, in household.yaml's order, and each description is well formed", () => {
  expect(KNOWN_INBOX_KINDS.map((kind) => kind.kind)).toEqual(pollSourceSchema.options.map((option) => option.shape.kind.value));
  for (const kind of KNOWN_INBOX_KINDS) expect([kind.kind, describedInboxProblem(kind)]).toEqual([kind.kind, undefined]);
  expect(Object.keys(FIXTURES)).toEqual(KNOWN_INBOX_KINDS.map((kind) => kind.kind));
});

test("core's fingerprint equals today's for every kind, byte for byte, with defaults filled and without", () => {
  for (const [kind, raw] of Object.entries(FIXTURES)) {
    const source = pollSourceSchema.parse(raw);
    expect([kind, inboxFingerprint(knownInboxKind(kind)!, source)]).toEqual([kind, before(source)]);
    // A source given its fields' defaults by the schema (`headers: {}`, `timeoutMs`, `mailbox`): the same as before too.
    const sparse = pollSourceSchema.parse(Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([key]) => ["kind", "token", "url", "host", "port", "username", "password", "monitor"].includes(key))));
    expect([kind, inboxFingerprint(knownInboxKind(kind)!, sparse)]).toEqual([kind, before(sparse)]);
    // Through an inbox's envelope, as household.yaml is read.
    const inbox = houseInboxSchema.parse({ name: "x", title: "X", channel: "1", pets: [], source: raw });
    expect(inboxFingerprint(knownInboxKind(kind)!, inbox.source)).toBe(before(inbox.source));
  }
});

test("fingerprints are pinned: a kind's identity never changes unnoticed", () => {
  const now = Object.fromEntries(Object.entries(FIXTURES).map(([kind, raw]) => [kind, inboxFingerprint(knownInboxKind(kind)!, pollSourceSchema.parse(raw))]));
  expect(now).toEqual(PINNED);
});

test("a credential, a header, the TLS settings never change a fingerprint; the address and the account do", () => {
  const imap = pollSourceSchema.parse(FIXTURES.imap);
  const fp = (source: unknown) => inboxFingerprint(knownInboxKind((source as PollSource).kind)!, pollSourceSchema.parse(source));
  expect(fp({ ...imap, password: "rotated", security: "tls", tlsCertificate: undefined })).toBe(fp(imap));
  expect(fp({ ...imap, host: "imap.other.example" })).not.toBe(fp(imap));
  expect(fp({ ...imap, username: "you@example.com" })).not.toBe(fp(imap));
  const rss = pollSourceSchema.parse(FIXTURES.rss);
  expect(fp({ ...rss, headers: {} })).toBe(fp(rss));
  expect(fp({ ...rss, url: "https://example.com/other" })).not.toBe(fp(rss));
  // A Telegram bot by its id alone: its token rotated, the same bot.
  expect(fp({ kind: "telegram-bot", token: `12345:${"B".repeat(35)}` })).toBe(fp(FIXTURES["telegram-bot"]));
  expect(fp({ kind: "telegram-bot", token: `54321:${"A".repeat(35)}` })).not.toBe(fp(FIXTURES["telegram-bot"]));
  // Nothing secret in what is hashed.
  for (const [kind, raw] of Object.entries(FIXTURES)) {
    const source = pollSourceSchema.parse(raw);
    const input = JSON.stringify(fingerprintInput(knownInboxKind(kind)!, source));
    for (const { value } of credentialEntries(knownInboxKind(kind)!, source)) expect([kind, input.includes(value) && !value.startsWith("12345")]).toEqual([kind, false]);
  }
});

test("credentials by their described paths: the same entries and the same emptied source as before", () => {
  const imap = pollSourceSchema.parse(FIXTURES.imap), rss = pollSourceSchema.parse(FIXTURES.rss), bot = pollSourceSchema.parse(FIXTURES["telegram-bot"]);
  expect(sourceCredentials(imap)).toEqual([{ at: "password", value: "mail-password", token: false }]);
  expect(sourceCredentials(rss)).toEqual([{ at: "header Authorization", value: "Bearer feed-token", token: false }, { at: "header Accept", value: "application/rss+xml", token: false }]);
  expect(sourceCredentials(bot)).toEqual([{ at: "token", value: `12345:${"A".repeat(35)}`, token: true }]);
  expect(withoutCredentials(bot)).toEqual({ kind: "telegram-bot", token: "" });
  expect(withoutCredentials(imap)).toEqual({ ...(imap as Record<string, unknown>), password: "" } as PollSource);
  expect(Object.keys(withoutCredentials(rss))).toEqual(Object.keys(rss));
  expect(withoutCredentials(rss)).toEqual({ kind: "rss", url: "https://example.com/…/…/…?key=…", headers: { Authorization: "", Accept: "" } });
});

test("a plugin's description is refused unless it is in the closed forms, its credentials outside its identity", () => {
  const z = pollSourceSchema;
  const good = { kind: "notes", label: "Notes", schema: z, credentials: ["token"], identity: { omit: ["token"] } };
  expect(describedInboxProblem(good)).toBeUndefined();
  expect(describedInboxProblem({ ...good, kind: "Notes" })).toContain("lower-case");
  expect(describedInboxProblem({ ...good, schema: {} })).toContain("lib.z");
  expect(describedInboxProblem({ ...good, credentials: ["a.b"] })).toContain("field names");
  expect(describedInboxProblem({ ...good, identity: { omit: [] } })).toBe("its inbox source notes: its identity must omit its credential token");
  expect(describedInboxProblem({ ...good, identity: { omit: ["token"], botOf: "token" } })).toContain("{omit: [fields]} or {botOf: field}");
  expect(describedInboxProblem({ ...good, identity: { botOf: "bot" } })).toContain("no other credential");
  expect(describedInboxProblem({ ...good, destination: { url: "url", host: "h" } })).toContain("destination");
  expect(describedInboxProblem({ ...good, destination: { host: "host", port: "port" } })).toBeUndefined();
});

test("inbox secrets for redaction come from each kind's described credential paths, a plugin's kind's too (review M2)", async () => {
  const { householdSecrets } = await import("../../src/core/redact");
  const { knownChannelKinds } = await import("../../src/app/kinds");
  const { z } = await import("zod");
  const house = (sources: unknown[]) => ({ keys: [], houses: [{ name: "w", channels: [], inboxes: sources.map((source) => ({ source })) }] }) as never;
  const core = householdSecrets(house([FIXTURES.imap, FIXTURES["telegram-bot"], FIXTURES.datadog]), knownChannelKinds());
  for (const value of ["mail-password", "me@example.com:mail-password", `12345:${"A".repeat(35)}`, "dd-api-key-1234", "dd-app-key-5678"]) expect([value, core.includes(value)]).toEqual([value, true]);
  const notes = { kind: "notes", server: "notes.example.com", apiKey: "notes-api-key-9876" };
  const described = { kind: "notes", label: "Notes", schema: z.strictObject({ server: z.string(), apiKey: z.string() }), credentials: ["apiKey"], identity: { omit: ["apiKey"] } };
  expect(householdSecrets(house([notes]), knownChannelKinds(), (kind) => (kind === "notes" ? described : undefined))).toContain("notes-api-key-9876");
  // Its provider off: no description, its credential field unknown by name.
  expect(householdSecrets(house([notes]), knownChannelKinds())).not.toContain("notes-api-key-9876");
  // The web chat's masking takes the descriptions the same way.
  const { chatSecrets } = await import("../../src/core/redact");
  expect(chatSecrets(house([notes]), knownChannelKinds(), [], (kind) => (kind === "notes" ? described : undefined))).toContain("notes-api-key-9876");
  expect(chatSecrets(house([notes]), knownChannelKinds())).not.toContain("notes-api-key-9876");
});

test("plugin Inboxes describes the http family as core always has: its label, credentials, destination and identity; its schemas read household.yaml's sources to the same fields, so their fingerprints never move (P5.6)", async () => {
  const { pluginLib } = await import("../../src/app/plugin-host");
  const { describedSources, HTTP_KINDS } = await import("../../src/plugins/inbox/sources");
  const described = describedSources(pluginLib());
  expect(described.map((kind) => kind.kind)).toEqual([...HTTP_KINDS]);
  for (const kind of described) {
    const known = knownInboxKind(kind.kind)!;
    const { schema: _ours, ...ours } = kind;
    const { schema: _core, ...core } = known;
    expect(ours).toEqual(core);
    const { kind: name, ...rest } = FIXTURES[kind.kind] as { kind: string } & Record<string, unknown>;
    const viaPlugin = { kind: name, ...(kind.schema.parse(rest) as Record<string, unknown>) };
    expect(JSON.stringify(viaPlugin)).toBe(JSON.stringify(pollSourceSchema.parse(FIXTURES[kind.kind])));
    expect([kind.kind, inboxFingerprint(kind, viaPlugin as never)] as unknown[]).toEqual([kind.kind, PINNED[kind.kind]]);
    // What household.yaml refuses of a source, its schema refuses too, and what it takes sparse it fills alike.
    for (const bad of [{ ...rest, url: "https://u:p@example.com/x" }, { ...rest, url: "ftp://example.com/" }, { ...rest, headers: { Host: "x" } }, { ...rest, extra: 1 }]) {
      expect([kind.kind, kind.schema.safeParse(bad).success]).toEqual([kind.kind, pollSourceSchema.safeParse({ kind: name, ...bad }).success]);
    }
    const sparse = { url: "https://example.com/feed", ...(kind.kind === "datadog" ? { monitor: "1" } : {}) };
    expect(JSON.stringify({ kind: name, ...(kind.schema.parse(sparse) as Record<string, unknown>) })).toBe(JSON.stringify(pollSourceSchema.parse({ kind: name, ...sparse })));
  }
});
