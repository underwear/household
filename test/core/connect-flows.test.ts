import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { callbackParams, checkedAuthorizeUrl, checkedDeviceStart, checkedNewConnection, checkedPaste, flowFieldsSchema, flowFieldsWithDefaults, flowSpecProblem, oauthCookie, pasteRedirectOf, signedInPath } from "../../src/core/connect-flows";
import { connectorContributionsProblem, describedConnectorProblem } from "../../src/core/connector-contract";

/*
 * The frame core keeps around a plugin's connect flows (p4-design.md §3.3, M4): the URL a plugin's `authorize` gives,
 * the address an owner pastes, a provider's redirect back, a device code's page, the one path a sign-in may return to.
 * And the connector contract's static rules for what `describe` and `activate` give (§3.1).
 */

const expect_ = { browserHosts: ["login.ledger-fixture.com"], state: "S".repeat(43), challenge: "C".repeat(43), redirectUri: "http://127.0.0.1:8780/api/connectors/ledger/callback" };
const authorize = (params: Record<string, string>, host = "login.ledger-fixture.com", scheme = "https") => `${scheme}://${host}/authorize?${new URLSearchParams(params)}`;
const good = { state: expect_.state, code_challenge: expect_.challenge, code_challenge_method: "S256", redirect_uri: expect_.redirectUri, client_id: "c" };

describe("an authorize URL, checked before the owner's browser is sent to it", () => {
  test("the plugin's own, carrying exactly this flow's state, challenge and redirect: taken (a URL object or text)", () => {
    expect(checkedAuthorizeUrl(authorize(good), expect_)).toHaveProperty("url");
    expect(checkedAuthorizeUrl(new URL(authorize(good)), expect_)).toHaveProperty("url");
    // No redirect_uri at all is the provider's default: allowed (Google's and Slack's carry it).
    const { redirect_uri: _, ...without } = good;
    expect(checkedAuthorizeUrl(authorize(without), expect_)).toHaveProperty("url");
    // The host as the manifest has it, whatever its case.
    expect(checkedAuthorizeUrl(authorize(good, "LOGIN.ledger-fixture.com"), expect_)).toHaveProperty("url");
  });
  test.each([
    ["an off-list host", authorize(good, "login.attacker.example"), "which its manifest does not name"],
    ["plain http", authorize(good, "login.ledger-fixture.com", "http"), "not a plain https address"],
    ["a port", authorize(good, "login.ledger-fixture.com:8443"), "not a plain https address"],
    ["a user", authorize(good, "me@login.ledger-fixture.com"), "not a plain https address"],
    ["no state", authorize({ ...good, state: "" }), "this sign-in's state"],
    ["another state", authorize({ ...good, state: "T".repeat(43) }), "this sign-in's state"],
    ["two states", `${authorize(good)}&state=${expect_.state}`, "this sign-in's state"],
    ["another challenge", authorize({ ...good, code_challenge: "D".repeat(43) }), "this sign-in's challenge"],
    ["a plain challenge", authorize({ ...good, code_challenge_method: "plain" }), "as S256"],
    ["no challenge method (the provider's default is plain)", authorize((({ code_challenge_method: _, ...rest }) => rest)(good)), "as S256"],
    ["two challenge methods", `${authorize(good)}&code_challenge_method=S256`, "as S256"],
    ["a foreign redirect_uri", authorize({ ...good, redirect_uri: "https://attacker.example/steal" }), "somewhere other than Household's own"],
    ["two redirect_uris", `${authorize(good)}&redirect_uri=${encodeURIComponent(expect_.redirectUri)}`, "somewhere other than Household's own"],
    ["no address", 42, "it gave no sign-in address"],
    ["not an address", "not a url", "it gave no sign-in address"],
  ])("refused: %s", (_name, given, words) => {
    const checked = checkedAuthorizeUrl(given, expect_);
    expect("refused" in checked && checked.refused).toContain(words);
  });
});

describe("a pasted address, checked by core before the plugin sees only its code", () => {
  const page = "https://pages.ledger-fixture.com/callback/";
  const pasted = (query: string, base = page) => `${base}?${query}`;
  test("the page it ended on, one state, one code: its state and code", () => {
    expect(checkedPaste(pasted("state=abc&code=xyz"), page)).toEqual({ state: "abc", code: "xyz" });
    expect(checkedPaste(`  ${pasted("code=xyz&state=abc")}\n`, page)).toEqual({ state: "abc", code: "xyz" });
  });
  test("an error from the provider: the owner said no", () => {
    expect(checkedPaste(pasted("state=abc&error=access_denied"), page)).toEqual({ state: "abc", denied: true });
  });
  test.each([
    ["two states", pasted("state=abc&state=def&code=xyz")],
    ["a hash", `${pasted("state=abc&code=xyz")}#frag`],
    ["a user", "https://me@pages.ledger-fixture.com/callback/?state=abc&code=xyz"],
    ["another path", pasted("state=abc&code=xyz", "https://pages.ledger-fixture.com/other/")],
    ["another host", pasted("state=abc&code=xyz", "https://pages.attacker.example/callback/")],
    ["plain http", pasted("state=abc&code=xyz", "http://pages.ledger-fixture.com/callback/")],
    ["no state", pasted("code=xyz")],
    ["two codes", pasted("state=abc&code=x&code=y")],
    ["no code", pasted("state=abc")],
    ["a code too long", pasted(`state=abc&code=${"x".repeat(4097)}`)],
    ["not an address", "state=abc&code=xyz"],
    ["nothing", undefined],
  ])("refused: %s", (_name, text) => {
    expect(checkedPaste(text, page)).toHaveProperty("refused");
  });
});

test("a provider's redirect back: exactly one state, at most one code, an error the owner's no", () => {
  const at = (query: string) => new URL(`http://127.0.0.1:1/api/connectors/ledger/callback?${query}`);
  expect(callbackParams(at("state=a&code=b"))).toEqual({ state: "a", code: "b" });
  expect(callbackParams(at("state=a&error=x"))).toEqual({ state: "a", denied: true });
  expect(callbackParams(at("state=a&state=a&code=b"))).toBeUndefined();
  expect(callbackParams(at("state=a&code=b&code=c"))).toBeUndefined();
  expect(callbackParams(at("code=b"))).toBeUndefined();
});

test("a device code's start: an https page on a declared host; its pace and its end bounded by core", () => {
  const start = { userCode: "ABCD-1234", verificationUri: "https://login.ledger-fixture.com/device", intervalS: 1, expiresInS: 99_999, handle: "h" };
  expect(checkedDeviceStart(start, ["login.ledger-fixture.com"])).toEqual({ ...start, intervalS: 5, expiresInS: 1800 });
  expect(checkedDeviceStart({ ...start, verificationUri: "http://login.ledger-fixture.com/device" }, ["login.ledger-fixture.com"])).toHaveProperty("refused");
  expect(checkedDeviceStart({ ...start, verificationUri: "https://phish.example/device" }, ["login.ledger-fixture.com"])).toHaveProperty("refused");
  expect(checkedDeviceStart({ ...start, userCode: "a\u0007b" }, ["login.ledger-fixture.com"])).toHaveProperty("refused");
  expect(checkedDeviceStart({ ...start, handle: "" }, ["login.ledger-fixture.com"])).toHaveProperty("refused");
});

test("where /login sends a browser once signed in: a flow's begin link, or the setup (house onboard's), never anywhere else", () => {
  const begin = `/api/connectors/ledger/begin/${"a".repeat(43)}`;
  expect(signedInPath(begin)).toBe(begin);
  expect(signedInPath("/setup")).toBe("/setup");
  for (const next of [null, "", "/", "//attacker.example", "https://attacker.example/", "/houses/work", "/setup/", "/setup?x=1", "//setup", "/setup/../x", "https://attacker.example/setup", `/api/connectors/ledger/begin/${"a".repeat(42)}`, `/api/connectors/Ledger/begin/${"a".repeat(43)}`, `${begin}?x=1`, `${begin}/x`, `/api/connectors/ledger/callback`]) expect(signedInPath(next)).toBe("/");
});

test("the sign-in's cookie: its path the kind's callback alone, ten minutes, Lax, HttpOnly", () => {
  expect(oauthCookie("8780", "ledger", "sess")).toBe("household_oauth_8780=sess; HttpOnly; SameSite=Lax; Path=/api/connectors/ledger/callback; Max-Age=600");
  expect(oauthCookie("8780", "ledger", "sess", true)).toContain("Max-Age=0");
});

test("a new connection a handler gives: a usable id, its account's identity; its account's words one line", () => {
  expect(checkedNewConnection({ connection: "c-1", account: "Ann\n<b>", accountId: "acct" })).toEqual({ connection: "c-1", account: "Ann <b>", accountId: "acct" });
  for (const bad of [{ connection: "a/b", accountId: "x" }, { connection: "flows", accountId: "x" }, { connection: "ok", accountId: "" }, null]) expect(checkedNewConnection(bad)).toHaveProperty("refused");
});

describe("a flow's fields", () => {
  test("its spec: short keys, never who connects or for whom; options of its own", () => {
    expect(flowSpecProblem({ kind: "form", label: "Key", fields: [{ key: "apiKey", label: "API key", type: "string", secret: true }] })).toBeUndefined();
    expect(flowSpecProblem({ kind: "fax", label: "Fax" })).toContain("oauth, paste, device or form");
    expect(flowSpecProblem({ kind: "form", label: "Key", fields: [{ key: "pets", label: "Bots", type: "string" }] })).toContain("Household's");
    expect(flowSpecProblem({ kind: "form", label: "Key", fields: [{ key: "a", label: "A", type: "string" }, { key: "a", label: "A", type: "string" }] })).toContain("two fields a");
    expect(flowSpecProblem({ kind: "form", label: "Key", fields: [{ key: "a", label: "A", type: "enum", options: [] }] })).toContain("1 to 50 options");
  });
  test("what the owner gave, against its spec: its own keys, its types, an option among its options", () => {
    const schema = flowFieldsSchema([{ key: "books", label: "Books", type: "enums", options: [{ value: "main", label: "Main" }] }, { key: "name", label: "Name", type: "string", maxLength: 3 }, { key: "on", label: "On", type: "boolean" }]);
    expect(schema.safeParse({ books: ["main"], name: "abc", on: true }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ books: ["other"] }).success).toBe(false);
    expect(schema.safeParse({ books: ["main", "main"] }).success).toBe(false);
    expect(schema.safeParse({ name: "abcd" }).success).toBe(false);
    expect(schema.safeParse({ extra: 1 }).success).toBe(false);
  });
});

describe("the contract's static rules (describe, activate)", () => {
  const hosts = { browserHosts: ["login.ledger-fixture.com"], pasteRedirects: ["https://pages.ledger-fixture.com/callback/"] };
  const descriptor = (id: string, more: Record<string, unknown> = {}) => ({ provider: "connector:ledger", id, version: 1, keys: "writes", content: z.strictObject({}), preview: () => undefined, request: () => ({}), ...more });
  const described = (more: Record<string, unknown> = {}) => ({
    kind: "ledger", label: "Ledger", connect: [{ kind: "form", label: "Key" }],
    operations: [{ id: "a.read", access: "read", description: "Reads.", params: z.strictObject({}) }, { id: "a.write", description: "Writes.", params: z.strictObject({}) }],
    approvals: [descriptor("a.write")], ...more,
  });
  const schemaOf = (params: z.ZodType) => z.toJSONSchema(params, { unrepresentable: "any", io: "input" });
  test("a valid kind passes", () => {
    expect(describedConnectorProblem(described(), hosts, schemaOf)).toBeUndefined();
  });
  test.each([
    ["an unmarked operation is a write: it needs an approval", described({ approvals: [] }), "needs exactly one approval"],
    ["a read with an approval", described({ approvals: [descriptor("a.write"), descriptor("a.read")] }), "reads, so it has no approval"],
    ["two operations of one id", described({ operations: [{ id: "a.read", access: "read", description: "R.", params: z.strictObject({}) }, { id: "a.read", access: "read", description: "R.", params: z.strictObject({}) }], approvals: [] }), "declares the operation a.read twice"],
    ["an approval of another provider", described({ approvals: [descriptor("a.write", { provider: "connector:mail" })] }), "is not connector:ledger's"],
    ["an approval of version 0", described({ approvals: [descriptor("a.write", { version: 0 })] }), "a version of 1 or more"],
    ["an approval in another key space", described({ approvals: [descriptor("a.write", { keys: "smtp" })] }), "keys: \"writes\""],
    ["an approval of an undeclared operation", described({ approvals: [descriptor("a.write"), descriptor("b.write")] }), "an approval for an operation it does not declare"],
    ["parameters not made with zod", described({ operations: [{ id: "a.read", access: "read", description: "R.", params: { type: "object" } }], approvals: [] }), "no parameters' schema"],
    ["a parameter naming the workspace", described({ operations: [{ id: "a.read", access: "read", description: "R.", params: z.strictObject({ filter: z.strictObject({ workspace: z.string() }) }) }], approvals: [] }), "takes \"workspace\""],
    ["a parameter naming the bot", described({ operations: [{ id: "a.read", access: "read", description: "R.", params: z.strictObject({ Bot: z.string() }) }], approvals: [] }), "takes \"Bot\""],
    ["notes too long", described({ notes: "x".repeat(1001) }), "notes are printable text of at most 1000 characters"],
    ["notes with a control character", described({ notes: "a\u0000b" }), "notes are printable text"],
    ["a result cap past 1 MiB", described({ maxResultBytes: 2 * 1024 * 1024 }), "from 1 KiB to 1 MiB"],
    ["two form flows", described({ connect: [{ kind: "form", label: "A" }, { kind: "form", label: "B" }] }), "two form flows"],
  ])("refused: %s", (_name, connector, words) => {
    expect(describedConnectorProblem(connector, hosts, schemaOf)).toContain(words);
  });
  test("a paste flow names its page when the manifest has several; it must be one of them; no other flow names one", () => {
    const two = { browserHosts: hosts.browserHosts, pasteRedirects: ["https://pages.ledger-fixture.com/callback/", "https://pages.ledger-fixture.com/eu/callback/"] };
    expect(describedConnectorProblem(described({ connect: [{ kind: "paste", label: "Paste" }] }), hosts, schemaOf)).toBeUndefined();
    expect(describedConnectorProblem(described({ connect: [{ kind: "paste", label: "Paste" }] }), two, schemaOf)).toContain("must say which of its manifest's pasteRedirects it ends on (redirect)");
    expect(describedConnectorProblem(described({ connect: [{ kind: "paste", label: "Paste", redirect: two.pasteRedirects[1] }] }), two, schemaOf)).toBeUndefined();
    expect(describedConnectorProblem(described({ connect: [{ kind: "paste", label: "Paste", redirect: "https://attacker.example/callback/" }] }), two, schemaOf)).toContain("ends on a page its manifest does not name");
    expect(describedConnectorProblem(described({ connect: [{ kind: "form", label: "Key", redirect: two.pasteRedirects[0] }] }), two, schemaOf)).toContain("only a paste flow names its redirect");
    expect(pasteRedirectOf({}, two.pasteRedirects)).toBeUndefined();
    expect(pasteRedirectOf({}, hosts.pasteRedirects)).toBe(hosts.pasteRedirects[0]);
    expect(pasteRedirectOf({ redirect: two.pasteRedirects[1] }, two.pasteRedirects)).toBe(two.pasteRedirects[1]);
  });
  test("parameters strict all the way down: no loose object, record, pattern, any or custom; a schema that can't be read refused", () => {
    const params = (schema: z.ZodType) => described({ operations: [{ id: "a.read", access: "read", description: "R.", params: schema }], approvals: [] });
    for (const [name, schema] of [
      ["a record", z.strictObject({ filter: z.record(z.string(), z.string()) })],
      ["a loose object", z.looseObject({ a: z.string() })],
      ["an object that isn't strict", z.strictObject({ nested: z.object({ a: z.string() }) })],
      ["any", z.strictObject({ value: z.any() })],
      ["unknown", z.strictObject({ value: z.unknown() })],
      ["custom", z.strictObject({ value: z.custom<string>((value) => typeof value === "string") })],
      ["a nested record", z.strictObject({ a: z.array(z.strictObject({ b: z.record(z.string(), z.number()) })) })],
      ["a record inside a union", z.strictObject({ a: z.union([z.string(), z.record(z.string(), z.string())]) })],
    ] as const) expect([name, describedConnectorProblem(params(schema), hosts, schemaOf)]).toEqual([name, expect.stringContaining("strict all the way down")]);
    // A strict object of enums, arrays, nullables, literals and defaults is fine.
    expect(describedConnectorProblem(params(z.strictObject({ a: z.enum(["x"]).optional(), b: z.array(z.string()).max(3), c: z.string().nullable(), d: z.literal(1), e: z.number().default(2), f: z.strictObject({ g: z.boolean() }) })), hosts, schemaOf)).toBeUndefined();
    // Its JSON Schema could not be made: refused, never taken as an open one.
    for (const none of [undefined, null]) expect(describedConnectorProblem(params(z.strictObject({})), hosts, () => none)).toContain("can't be read as JSON Schema");
  });
  test("oauth, paste and device need the hosts the browser is sent to", () => {
    for (const kind of ["oauth", "device"]) expect(describedConnectorProblem(described({ connect: [{ kind, label: "Sign in" }] }), { browserHosts: [], pasteRedirects: [] }, schemaOf)).toContain("browserHosts");
    expect(describedConnectorProblem(described({ connect: [{ kind: "paste", label: "Paste" }] }), { browserHosts: hosts.browserHosts, pasteRedirects: [] }, schemaOf)).toContain("pasteRedirects");
  });
  test("activate: each kind described, with its flows' handlers", () => {
    const kinds = [described() as never];
    const given = (more: Record<string, unknown> = {}) => ({ kind: "ledger", connections: () => [], disconnect: async () => {}, read: async () => ({}), write: { execute: async () => ({}) }, flows: { form: { submit: async () => ({}) } }, ...more });
    expect(connectorContributionsProblem([given()], kinds)).toBeUndefined();
    expect(connectorContributionsProblem([], kinds)).toContain("does not contribute it");
    expect(connectorContributionsProblem([given(), given()], kinds)).toContain("twice");
    expect(connectorContributionsProblem([given({ kind: "other" })], kinds)).toContain("did not describe");
    expect(connectorContributionsProblem([given({ flows: {} })], kinds)).toContain("form flow needs submit()");
    expect(connectorContributionsProblem([given({ write: {} })], kinds)).toContain("write.execute()");
  });
});

test("a field's default is a value it takes, never a secret's; a flow's fields given are over a reconnected connection's, over the defaults", () => {
  const services = { key: "services", label: "Services", type: "enums" as const, options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] };
  expect(flowSpecProblem({ kind: "oauth", label: "Sign in", fields: [{ ...services, default: ["a", "b"] }] })).toBeUndefined();
  expect(flowSpecProblem({ kind: "oauth", label: "Sign in", fields: [{ ...services, default: ["c"] }] })).toContain("default is not a value it takes");
  expect(flowSpecProblem({ kind: "form", label: "Key", fields: [{ key: "apiKey", label: "Key", type: "string", secret: true, default: "sk-1" }] })).toContain("is secret, so it has no default");
  const fields = [{ ...services, default: ["a", "b"] }, { key: "apiKey", label: "Key", type: "string" as const, secret: true as const }];
  expect(flowFieldsWithDefaults(fields, {})).toEqual({ services: ["a", "b"] });
  expect(flowFieldsWithDefaults(fields, {}, { services: ["a"], apiKey: "from-the-connection", other: 1 })).toEqual({ services: ["a"] });
  expect(flowFieldsWithDefaults(fields, { services: ["b"] }, { services: ["a"] })).toEqual({ services: ["b"] });
  expect(flowFieldsWithDefaults(fields, {}, { services: ["zzz"] })).toEqual({ services: ["a", "b"] });
});
