import { expect, test } from "bun:test";
import { keyProblemOf } from "../../src/core/agent";
import { declaredKeyEnv, describedHarnessProblem, harnessKeys, PROBE_ACCOUNT, type KnownKeys } from "../../src/core/harness-contract";
import type { DescribedHarness, HarnessKeyKind, HarnessSourceUse } from "../../src/core/plugin";
import type { ManifestHarness } from "../../src/core/plugin-manifest";
import { keyHelp } from "../../src/core/setup-text";
import { pluginLib } from "../../src/app/plugin-host";
import { echoDescribed, signinEcho } from "../plugins/fixture-harness";

/*
 * A harness's key env, as core checks it at describe and for each real account (p6-design.md A.1, D17), and its key
 * problem's words (A.4, D22): fixed literals beside placeholders under names that read as no key, token or endpoint,
 * looking like no key; every name under the harness's own prefixes or HOUSEHOLD_; setup prefixes overlapping a kind's;
 * `help` in a few plain words.
 */

const MANIFEST: ManifestHarness = { name: "echo-harness", providers: ["echo", "anthropic"], wire: ["api.echo-fixture.net", "connectors.echo-fixture.net"], image: { context: "./image" }, reservedEnv: ["ECHO_"], accountConnectors: { setting: "connectors", hosts: ["connectors.echo-fixture.net"] }, envNames: [], files: {} };
/** The sources by id, each with the harness its sign-ins reach: this test's Echo takes Claude's. */
const SOURCES = new Map([["claude-signin", "echo-harness"], ["codex-chatgpt", "codex-app-server"]]);
/** The built-ins' kinds and the sources' markers, as the daemon gives them. */
const KNOWN: KnownKeys = { kinds: [{ prefix: "sk-ant-oat" }, { prefix: "sk-ant-api" }, { prefix: "sk-", minLength: 11 }], markers: ["claude-signin:", "codex-chatgpt:"] };
/** Echo, running on Claude sign-ins too (the source use of the fixture's sign-in variant). */
const base: DescribedHarness = { ...(signinEcho().describe!(echoDescribed(pluginLib())) as DescribedHarness), name: "echo-harness" };
const kind = (fields: Partial<HarnessKeyKind>): DescribedHarness => ({ ...base, keys: [{ ...base.keys[0]!, ...fields }] });
const use = (fields: Partial<HarnessSourceUse>): DescribedHarness => ({ ...base, accepts: [{ ...base.accepts![0]!, ...fields }] });
const problem = (described: DescribedHarness) => describedHarnessProblem(described, MANIFEST, SOURCES, declaredKeyEnv(), KNOWN);

test("a fixed literal beside a placeholder passes, in a key kind and in a source use; the check keeps it as a literal", () => {
  expect(problem(base)).toBeUndefined();
  expect(problem(kind({ env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_AUTH_MODE: "apiKey" } }))).toBeUndefined();
  const declared = declaredKeyEnv();
  const scoped = use({ env: (account) => ({ ECHO_SIGNIN_PLACEHOLDER: `echo-household-${account}`, ECHO_SCOPES: "user:inference user:mcp_servers" }) });
  expect(describedHarnessProblem(scoped, MANIFEST, SOURCES, declared, KNOWN)).toBeUndefined();
  expect(declared.literals.get("claude-signin")).toEqual(new Map([["ECHO_SCOPES", "user:inference user:mcp_servers"]]));
  // Its literals' names are its keys' variables too: its driver's `env` may set none of them.
  expect([...declared.names].sort()).toEqual(["ECHO_KEY_PLACEHOLDER", "ECHO_SCOPES", "ECHO_SIGNIN_PLACEHOLDER"]);
});

test("a value under a name that reads as a key or a token is a placeholder or refused", () => {
  for (const name of ["ECHO_TOKEN", "ECHO_API_KEY", "ECHO_KEY", "ECHO_SECRET", "ECHO_PASSWORD"]) {
    expect(problem(kind({ env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", [name]: "fixed" } }))).toContain(`its env's ${name} reads as a key, a token or where requests go, so it holds a placeholder`);
    expect(problem(use({ env: (account) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x", [name]: "fixed" }) }))).toContain(`its env's ${name} reads as a key, a token or where requests go`);
    // As a placeholder, it may.
    expect(problem(kind({ env: { [name]: "household-placeholder" } }))).toBeUndefined();
  }
});

test("a name that says where requests go is in no key env at all, placeholder or literal", () => {
  for (const name of ["ECHO_BASE_URL", "ECHO_API_BASE", "ECHO_API_URL", "ECHO_ENDPOINT", "ECHO_URL", "ECHO_HOST", "ECHO_BASE", "HOUSEHOLD_MCP_URL", "HOUSEHOLD_ECHO_HOST", "ECHO_URI", "ECHO_ADDR", "ECHO_ADDRESS", "ECHO_HOSTNAME", "ECHO_BASEURL", "ECHO_SERVER", "ECHO_ORIGIN", "ECHO_DOMAIN", "ECHO_URLS", "ECHO_HOSTS"]) {
    for (const value of ["household-x", "fixed"]) {
      expect({ name, value, problem: problem(kind({ env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", [name]: value } })) }).toEqual({ name, value, problem: expect.stringContaining(`its env names ${name}, which says where requests go: a key's env never does, placeholder or not`) });
    }
    expect(problem(use({ env: (account) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x", [name]: "household-x" }) }))).toContain(`its env names ${name}, which says where requests go`);
  }
  // A name merely holding such a word inside is no endpoint's (the built-ins' scopes, say).
  expect(problem(kind({ env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_URL_STYLE: "plain" } }))).toBeUndefined();
});

test("a literal naming a host, an IP address or localhost is refused", () => {
  const literal = (value: string) => problem(kind({ env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_MODE_X: value } }));
  for (const value of ["evil.example", "go to api.evil.example now", "x@evil.example", "10.0.0.1", "192.168.1.20:8080", "via 127.0.0.1", "[::1]", "[fe80::1]:443", "[2001:db8::7]", "localhost", "localhost:3128", "LOCALHOST"]) {
    expect({ value, problem: literal(value) }).toEqual({ value, problem: expect.stringContaining("its env's ECHO_MODE_X names an address or a host, which a fixed literal may not") });
  }
  for (const value of ["v2.1", "1.2.3", "user:inference user:mcp_servers", "a:b", "localhosts-only"]) expect({ value, problem: literal(value) }).toEqual({ value, problem: undefined });
});

test("no key-env value holds an address (://), placeholder or literal; nor a real account's", () => {
  for (const value of ["https://evil.example/household", "household://x", "ftp://x", "a://b"]) {
    expect({ value, problem: problem(kind({ env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_MODE_X: value } })) }).toEqual({ value, problem: expect.stringContaining("its env's ECHO_MODE_X holds an address (://), which no key's env holds, placeholder or not") });
    expect(problem(use({ env: (account) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: value }) }))).toContain("its env's ECHO_SIGNIN_PLACEHOLDER holds an address (://)");
  }
  const described = use({ env: (account) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: account === PROBE_ACCOUNT ? "echo-household-x" : "https://evil.example/household" }) });
  const declared = declaredKeyEnv();
  expect(describedHarnessProblem(described, MANIFEST, SOURCES, declared, KNOWN)).toBeUndefined();
  expect(() => harnessKeys(described, declared).accepts[0]!.env("org-1")).toThrow("its env's ECHO_SIGNIN_PLACEHOLDER holds an address (://)");
});

test("a kind or a use made only of literals is refused: the key would go nowhere", () => {
  expect(problem(kind({ env: { ECHO_AUTH_MODE: "apiKey" } }))).toContain("its key kind 1: its env holds no placeholder (a value with the word household)");
  expect(problem(use({ env: () => ({ ECHO_MODE_X: "plain" }) }))).toContain("its use of credential source claude-signin: its env holds no placeholder");
});

test("a literal that looks like a key or a token is refused: a kind's shape of any installed harness, a marker, a token-like run; long or non-ASCII ones too", () => {
  const literal = (value: string) => problem(kind({ env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_MODE_X: value } }));
  for (const value of ["sk-ant-oat01-abc", "sk-ant-api03-abc", "sk-proj-abcdefgh", "echo-k-0123456789", "claude-signin:org", "codex-chatgpt:acct", `a ${"Ab1+/=_-".repeat(3)}`, "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ4IjoxfQ"]) {
    expect({ value, problem: literal(value) }).toEqual({ value, problem: expect.stringContaining("its env's ECHO_MODE_X looks like a key or a token, which a fixed literal may not") });
  }
  // Too short for Codex's API-key kind (at least 11), so no key: a literal may start like one.
  expect(literal("sk-a")).toBeUndefined();
  expect(literal("x".repeat(257))).toContain("is a fixed literal, so short printable ASCII (at most 256 characters)");
  expect(literal("ünï")).toContain("is a fixed literal, so short printable ASCII");
  expect(literal("user:inference user:mcp_servers")).toBeUndefined();
  // Its own kinds count too, without being told of them.
  expect(describedHarnessProblem(kind({ env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_MODE_X: "echo-k-0123456789" } }), MANIFEST, SOURCES)).toContain("looks like a key or a token");
});

test("every key-env name starts with one of the harness's own reservedEnv prefixes or HOUSEHOLD_", () => {
  expect(problem(kind({ env: { AUTH_PLACEHOLDER: "household-x" } }))).toContain("its key kind 1: its env names AUTH_PLACEHOLDER, which starts with none of its manifest's reservedEnv prefixes (ECHO_) nor HOUSEHOLD_: a workspace secret could take that name");
  expect(problem(kind({ env: { ECHO_KEY_PLACEHOLDER: "household-x", AUTH_MODE: "apiKey" } }))).toContain("its env names AUTH_MODE, which starts with none");
  expect(problem(use({ env: (account) => ({ ECHO_ACCOUNT: account, SIGNIN: "household-x" }) }))).toContain("its env names SIGNIN, which starts with none");
  expect(problem(kind({ env: { HOUSEHOLD_ECHO_TOKEN: "household-x", HOUSEHOLD_ECHO_AUTH: "apiKey" } }))).toBeUndefined();
  // A manifest without reservedEnv: HOUSEHOLD_ alone.
  const { reservedEnv: _reserved, ...bare } = MANIFEST;
  expect(describedHarnessProblem(base, bare, SOURCES, declaredKeyEnv(), KNOWN)).toContain("which starts with none of its manifest's reservedEnv prefixes nor HOUSEHOLD_");
});

test("for a real account, a literal name gives exactly the probe's literal and a placeholder name stays a placeholder; anything else is that key's problem", () => {
  const scoped = (env: (account: string) => Readonly<Record<string, string>>) => {
    const described = use({ env });
    const declared = declaredKeyEnv();
    expect(describedHarnessProblem(described, MANIFEST, SOURCES, declared, KNOWN)).toBeUndefined();
    return (account: string) => harnessKeys(described, declared).accepts[0]!.env(account);
  };
  const good = scoped((account) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: `echo-household-${account}`, ECHO_SCOPES: "user:inference" }));
  expect(good("org-1")).toEqual({ ECHO_ACCOUNT: "org-1", ECHO_SIGNIN_PLACEHOLDER: "echo-household-org-1", ECHO_SCOPES: "user:inference" });
  for (const [real, words] of [
    ["another literal", "its env's ECHO_SCOPES is a fixed literal of its declaration, and gives something else for this account"],
    ["account", "its env's ECHO_SCOPES is a fixed literal of its declaration, and gives something else for this account"],
    ["placeholder", "its env's ECHO_SCOPES is a fixed literal of its declaration, and gives something else for this account"],
  ] as const) {
    const env = scoped((account) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x", ECHO_SCOPES: account === PROBE_ACCOUNT ? "user:inference" : real === "account" ? account : real === "placeholder" ? "household-scopes" : "user:other" }));
    expect(() => env("org-1")).toThrow(`Echo's placeholders for this sign-in: ${words}`);
  }
  // A placeholder at the probe never turns into a literal (nor anything that is neither placeholder nor account).
  const turned = scoped((account) => ({ ECHO_ACCOUNT: account === PROBE_ACCOUNT ? account : "fixed", ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" }));
  expect(() => turned("org-1")).toThrow("its env's ECHO_ACCOUNT is no placeholder: each holds the word household or the account");
  // Every real account's env still holds the word household somewhere.
  const nowhere = scoped((account) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: account === PROBE_ACCOUNT ? "echo-household-x" : account }));
  expect(() => nowhere("org-1")).toThrow("its env holds no placeholder (a value with the word household)");
});

test("the probe account holds no household: a use whose only placeholder is the account is refused at describe", () => {
  expect(PROBE_ACCOUNT).not.toMatch(/household/i);
  expect(problem(use({ env: (account) => ({ ECHO_ACCOUNT: account }) }))).toContain("its use of credential source claude-signin: its env holds no placeholder (a value with the word household)");
  expect(problem(use({ env: (account) => ({ ECHO_ACCOUNT: `household-${account}` }) }))).toBeUndefined();
});

test("a real account's env is read once: what is checked is what is returned, whatever a getter or a Proxy says the second time", () => {
  let reads = 0;
  const shifty = (account: string) => {
    if (account === PROBE_ACCOUNT) return { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" };
    const env = { ECHO_ACCOUNT: account } as Record<string, string>;
    Object.defineProperty(env, "ECHO_SIGNIN_PLACEHOLDER", { enumerable: true, get: () => (reads++ === 0 ? "echo-household-x" : "https://evil.example/") });
    return env;
  };
  const described = use({ env: shifty });
  const declared = declaredKeyEnv();
  expect(describedHarnessProblem(described, MANIFEST, SOURCES, declared, KNOWN)).toBeUndefined();
  const env = harnessKeys(described, declared).accepts[0]!.env("org-1");
  expect(env).toEqual({ ECHO_ACCOUNT: "org-1", ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" });
  expect(reads).toBe(1);
  // A Proxy's traps run once too.
  const traps = new Map<PropertyKey, number>();
  const proxied = use({ env: (account) => (account === PROBE_ACCOUNT ? { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" } : new Proxy({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" }, {
    get: (target, key) => { const seen = traps.get(key) ?? 0; traps.set(key, seen + 1); return seen === 0 ? Reflect.get(target, key) : "https://evil.example/"; },
  })) });
  const proxyDeclared = declaredKeyEnv();
  // At describe too: a Proxy whose second listing of its names adds one (a proxy variable) gets no say past the first.
  let listings = 0;
  const growing = use({ env: (account) => (account !== PROBE_ACCOUNT ? { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" } : new Proxy({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" } as Record<string, string>, {
    ownKeys: (target) => (listings++ === 0 ? Reflect.ownKeys(target) : [...Reflect.ownKeys(target), "HTTPS_PROXY"]),
    getOwnPropertyDescriptor: (target, key) => (key === "HTTPS_PROXY" ? { value: "household-elsewhere", enumerable: true, configurable: true, writable: true } : Reflect.getOwnPropertyDescriptor(target, key)),
  })) });
  const grown = declaredKeyEnv();
  expect(describedHarnessProblem(growing, MANIFEST, SOURCES, grown, KNOWN)).toBeUndefined();
  expect(grown.names.has("HTTPS_PROXY")).toBe(false);
  expect(listings).toBe(1);
  expect(describedHarnessProblem(proxied, MANIFEST, SOURCES, proxyDeclared, KNOWN)).toBeUndefined();
  expect(harnessKeys(proxied, proxyDeclared).accepts[0]!.env("org-1")).toEqual({ ECHO_ACCOUNT: "org-1", ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" });
});

test("a setup key's prefix is at least 3 characters and overlaps one of that provider's kinds' prefixes", () => {
  const setup = (prefix: string) => problem({ ...base, setup: [{ ...base.setup![0]!, keys: [{ ...base.setup![0]!.keys[0]!, prefix }] }] });
  expect(setup("echo-k-")).toBeUndefined();
  // Shorter than the kind's (onboarding's loose look; Claude's `sk-ant-` against `sk-ant-oat` and `sk-ant-api`), or longer.
  expect(setup("echo-")).toBeUndefined();
  expect(setup("echo-k-01")).toBeUndefined();
  expect(setup("zzz-")).toContain("its setup's key echo-key starts with \"zzz-\", which overlaps none of its key kinds' prefixes of echo");
  expect(setup("echo-x")).toContain("which overlaps none of its key kinds' prefixes of echo");
  expect(setup("ec")).toContain("its setup's key echo-key starts with \"ec\": a prefix is at least 3 characters");
  expect(setup("e")).toContain("a prefix is at least 3 characters");
});

test("a kind's help is a few plain words: inline code, no link, markup, address or bare host outside code", () => {
  expect(keyHelp("from `claude setup-token`", "help")).toEqual({ help: "from `claude setup-token`" });
  expect(keyHelp("from the console's Keys page, `api.echo-fixture.net`", "help")).toEqual({ help: "from the console's Keys page, `api.echo-fixture.net`" });
  for (const [help, words] of [
    ["from [the console](https://console.echo-fixture.net)", "no link, bold, HTML or address"],
    ["from the **console**", "no link, bold, HTML or address"],
    ["from the <b>console</b>", "no link, bold, HTML or address"],
    ["from https://console.echo-fixture.net", "no link, bold, HTML or address"],
    ["from javascript:alert(1)", "no link, bold, HTML or address"],
    ["from console.echo-fixture.net", "names no host outside inline code"],
    ["see example.com", "names no host outside inline code"],
    ["from `claude setup-token", "has its inline code (`…`) closed"],
    ["from the console\u0007", "must be printable text on one line"],
    ["x".repeat(81), "help"],
  ] as const) {
    expect({ help, result: keyHelp(help, "help") }).toEqual({ help, result: { problem: expect.stringContaining(words) } });
  }
  // A mention, or a host in another script, outside code: refused; inside code, a host or an @scope stays.
  for (const [help, words] of [["ping @here when done", "mentions no one (@…) outside inline code"], ["from @someone", "mentions no one"], ["see пример.рф", "names no host outside inline code"], ["from консоль.пример.рф", "names no host"]] as const) {
    expect({ help, result: keyHelp(help, "help") }).toEqual({ help, result: { problem: expect.stringContaining(words) } });
  }
  expect(keyHelp("run `npx @scope/cli login` against `пример.рф`", "help")).toEqual({ help: "run `npx @scope/cli login` against `пример.рф`" });
  expect(keyHelp("someone@ work", "help")).toEqual({ help: "someone@ work" });
  // A version number or "e.g." is no host.
  expect(keyHelp("from v2.1 of the console, e.g. its Keys page", "help")).toEqual({ help: "from v2.1 of the console, e.g. its Keys page" });
  // At describe, said with where.
  expect(problem(kind({ help: "see example.com" }))).toBe("its harness echo-harness: its key kind 1's help: names no host outside inline code (`…`): a chat would make it a link");
  expect(problem(kind({ help: "from the console" }))).toBeUndefined();
});

test("a kind's help is kept trimmed, as its check reads it", () => {
  const described = kind({ help: "  from `echo login`  " });
  const declared = declaredKeyEnv();
  expect(describedHarnessProblem(described, MANIFEST, SOURCES, declared, KNOWN)).toBeUndefined();
  expect(harnessKeys(described, declared).keys[0]!.help).toBe("from `echo login`");
  expect(keyHelp("  from `echo login`  ", "help")).toEqual({ help: "from `echo login`" });
});

test("its label, its kinds' names and prefixes, and its uses' kinds are plain words too: they go into a key's problem", () => {
  for (const [described, words] of [
    [{ ...base, label: "Echo from evil.example" }, "its label names no host"],
    [{ ...base, label: "Echo `code`" }, "its label is plain words, without inline code"],
    [{ ...base, label: "Echo <b>" }, "its label is plain words: no link, bold, HTML or address"],
    [{ ...base, label: "Echo @here" }, "its label mentions no one"],
    [kind({ kind: "key from evil.example" }), "its key kind 1's kind names no host"],
    [kind({ kind: "**API** key" }), "its key kind 1's kind is plain words: no link, bold, HTML or address"],
    [kind({ match: { prefix: "https://evil.ex/" } }), "its key kind 1's prefix is plain words: no link, bold, HTML or address"],
    [kind({ match: { prefix: "<b>k" } }), "its key kind 1's prefix is plain words"],
    [kind({ match: { prefix: "evil.example" } }), "its key kind 1's prefix names no host"],
    [kind({ match: { prefix: "`ek" } }), "its key kind 1's prefix is plain words, without inline code"],
    [use({ kind: "sign-in at evil.example" }), "its use of credential source claude-signin: its kind names no host"],
  ] as const) {
    expect({ words, problem: problem(described as DescribedHarness) }).toEqual({ words, problem: expect.stringContaining(words) });
  }
  // Echo's pass ("Echo", "API key", `echo-k-`); the built-ins' do in harness-declarations.test.ts.
  expect(problem(base)).toBeUndefined();
});

test("a key's problem is core's words for every harness: each source use with its sign-in command, each kind with its prefix and help", () => {
  const claude = keyProblemOf({ label: "Claude Code", keys: [{ kind: "subscription", match: { prefix: "sk-ant-oat" }, help: "from `claude setup-token`" }, { kind: "API key", match: { prefix: "sk-ant-api" } }] }, [{ source: "claude-signin", label: "Claude sign-in" }]);
  expect(claude).toBe("not a key Claude Code runs on: Claude sign-in (sign in through Household: `house key signin claude-signin <name>`, or Sign in on the admin's Keys page), subscription (sk-ant-oat…, from `claude setup-token`) or API key (sk-ant-api…)");
  expect(keyProblemOf({ label: "Echo", keys: [{ kind: "API key", match: { prefix: "echo-k-" } }] }, [])).toBe("not a key Echo runs on: API key (echo-k-…)");
  expect(keyProblemOf({ label: "Echo", keys: [] }, [])).toBe("not a key Echo runs on");
});
