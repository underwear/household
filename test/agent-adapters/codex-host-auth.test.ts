import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexAuthEnvironment, readLocalCodexAuth } from "../../src/agent-adapters/codex-app-server/host-auth";
import { hasDuplicateKeys, parseChatgptStore, publishable } from "../../src/agent-adapters/codex-app-server/auth";
import { fakeJwt, storeText } from "./codex-store-fixture";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function home() { const dir = await mkdtemp(join(tmpdir(), "household-auth-test-")); dirs.push(dir); return dir; }
const REFUSED = "Codex ChatGPT authentication is unavailable or invalid; sign in to Codex again";

test("managed ChatGPT access token is account-bound and expires at JWT exp, without returning refresh credentials", async () => {
  const dir = await home();
  await writeFile(join(dir, "auth.json"), storeText({ expiresAt: 2_000_000 }));
  expect(await readLocalCodexAuth("account-1", { home: dir, now: 1000 })).toEqual({ accountId: "account-1", accessToken: JSON.parse(storeText({ expiresAt: 2_000_000 })).tokens.access_token, expiresAt: 2_000_000 });
  await expect(readLocalCodexAuth("other", { home: dir, now: 1000 })).rejects.toThrow(REFUSED);
  await expect(readLocalCodexAuth(undefined, { home: dir, now: 2_000_000 })).rejects.toThrow(REFUSED);
  await unlink(join(dir, "auth.json"));
  await expect(readLocalCodexAuth(undefined, { home: dir })).rejects.toThrow(REFUSED);
});

test("auth-only process environment discards provider/proxy credentials and configuration", () => {
  expect(codexAuthEnvironment("/isolated", { PATH: "/bin", HOME: "/host", OPENAI_API_KEY: "secret", CODEX_HOME: "/old", OPENAI_BASE_URL: "https://untrusted", HTTPS_PROXY: "http://untrusted", CODEX_ACCESS_TOKEN: "secret" })).toEqual({ CODEX_HOME: "/isolated", PATH: "/bin", HOME: "/host" });
});

/** A valid store with `change` applied to its parsed JSON. */
const changed = (change: (store: Record<string, any>) => void) => {
  const store = JSON.parse(storeText({ expiresAt: 4_000_000_000_000 }));
  change(store);
  return JSON.stringify(store);
};

test("H2: one strict parse of a store: whose, until when, and its public fields bounded; the bytes are never rewritten", () => {
  const text = storeText({ expiresAt: 4_000_000_000_000, issuedAt: 3_999_000_000_000, lastRefreshAt: 3_999_000_000_000 });
  expect(parseChatgptStore(text)).toEqual({ accountId: "account-1", accessToken: JSON.parse(text).tokens.access_token, expiresAt: 4_000_000_000_000, issuedAt: 3_999_000_000_000, lastRefreshAt: 3_999_000_000_000, email: "owner@example.invalid", plan: "plus" });
  // An expired access token still parses (its store renews); whether it may be published is separate.
  const expired = parseChatgptStore(storeText({ expiresAt: 1_000_000 }));
  expect([publishable(expired, 2_000_000), publishable(parseChatgptStore(text), 2_000_000)]).toEqual([false, true]);
});

test("H2: what isn't unambiguously a ChatGPT store of one account is refused, in fixed words quoting nothing", () => {
  const bad = [
    `\uFEFF${storeText({ expiresAt: 4_000_000_000_000 })}`,
    storeText({ expiresAt: 4_000_000_000_000 }).replace('"auth_mode": "chatgpt"', '"auth_mode": "chatgpt", "auth_mode": "chatgpt"'),
    changed((store) => { store.auth_mode = "apikey"; }),
    changed((store) => { store.OPENAI_API_KEY = "sk-secret-in-store"; }),
    changed((store) => { store.tokens.refresh_token = "   "; }),
    changed((store) => { delete store.tokens.id_token; }),
    changed((store) => { store.tokens.access_token = "malformed-token-secret"; }),
    changed((store) => { store.tokens.access_token = fakeJwt({ exp: "soon" }); }),
    changed((store) => { store.tokens.account_id = "account/../x"; }),
    changed((store) => { store.tokens.access_token = fakeJwt({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "account-2" } }); }),
    changed((store) => { store.tokens.id_token = fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "account-2" } }); }),
    changed((store) => { store.last_refresh = "not a time"; }),
    changed((store) => { store.tokens.refresh_token = "x".repeat(70_000); }),
    '{"token":"parse-error-secret', "null", "",
  ];
  for (const text of bad) {
    try { parseChatgptStore(text); throw new Error(`accepted: ${text.slice(0, 60)}`); }
    catch (error) { expect((error as Error).message).toBe(REFUSED); }
  }
});

test("H2: a public field that is a piece of a token, or not printable, is never shown", () => {
  const store = changed((each) => { each.tokens.id_token = fakeJwt({ email: "refresh-fake-1", "https://api.openai.com/auth": { chatgpt_plan_type: "pl\u0007us" } }); });
  const parsed = parseChatgptStore(store);
  expect([parsed.email, parsed.plan]).toEqual([undefined, undefined]);
});

test("duplicate keys are found at any depth, never inside strings", () => {
  expect(hasDuplicateKeys('{"a":1,"b":{"c":1,"c":2}}')).toBe(true);
  expect(hasDuplicateKeys('{"a":"{\\"a\\":1,\\"a\\":2}","b":[{"a":1},{"a":2}]}')).toBe(false);
  expect(hasDuplicateKeys('{"a":1,"a":1}')).toBe(true);
});
