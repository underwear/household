import { expect, test } from "bun:test";
import { DIALOG_MARGIN_MS, DIALOG_MIN_WAIT_MS, dialogLimit, keyUse, matchKey, sourceUseOf, type AgentAdapter, type SourceUse } from "../../src/core/agent";

const target = { host: "api.example.com", port: 443 };
const account = (prefix: string) => (value: string) => {
  const rest = value.slice(prefix.length);
  return value.startsWith(prefix) && /^[a-z0-9-]{1,32}$/.test(rest) ? rest : undefined;
};
const signin: SourceUse = {
  source: "fake-signin", marker: { prefix: "tok-signin:", account: account("tok-signin:"), label: "Fake sign-in" },
  kind: "sign-in", env: (acct) => ({ FAKE_ACCOUNT: acct }), wire: [{ target, header: "authorization", prefix: "Bearer " }], withoutToken: "empty",
};
type Harness = Pick<AgentAdapter, "name" | "providers" | "keys" | "accepts" | "keyProblem">;
// Its sign-in marker starts with one of its key kinds' prefixes; two providers share a prefix.
const harness: Harness = {
  name: "fake", providers: ["alpha", "beta"], keyProblem: "not a fake key",
  keys: [
    { provider: "alpha", kind: "alpha token", match: { prefix: "tok-", minLength: 8, maxLength: 12 }, env: { ALPHA: "household-alpha" }, wire: [{ target, header: "x-api-key", prefix: "" }] },
    { provider: "beta", kind: "beta token", match: { prefix: "tok-" }, env: { BETA: "household-beta" }, wire: [{ target, header: "authorization", prefix: "Bearer " }] },
  ],
  accepts: [signin],
};
const kind = (provider: string, value: string) => { const found = keyUse(harness, provider, value); return "problem" in found ? found.problem : found.kind; };

test("a sign-in's marker is matched before the key kinds, even when a kind's prefix covers it; a malformed one is no key", () => {
  expect(matchKey(harness, "alpha", "tok-signin:acct-1")).toEqual({ use: { kind: "sign-in", env: { FAKE_ACCOUNT: "acct-1" }, wire: [{ target, header: "authorization", prefix: "Bearer " }] }, account: "acct-1" });
  expect(kind("beta", "tok-signin:acct-1")).toBe("sign-in");
  // Its account malformed, it is still a marker (`sourceUseOf` says so too): never taken for a token of a kind.
  for (const value of ["tok-signin:", "tok-signin:BAD!"]) {
    expect(kind("alpha", value)).toBe("not a fake key");
    expect(sourceUseOf(harness, value)).toBe(signin);
  }
  expect(kind("alpha", "tok-abcd")).toBe("alpha token");
});

test("key kinds are tried for the key's provider only, in order, their length bounds included; another provider is refused", () => {
  expect(kind("alpha", "tok-abcd")).toBe("alpha token");
  expect(kind("beta", "tok-abcd")).toBe("beta token");
  // Bounds: 8 and 12 included, 7 and 13 not (then no alpha kind fits).
  expect(["tok-abc", "tok-abcd", "tok-abcdefgh", "tok-abcdefghi"].map((value) => kind("alpha", value))).toEqual(["not a fake key", "alpha token", "alpha token", "not a fake key"]);
  expect(kind("beta", "tok-abcdefghi")).toBe("beta token");
  expect(kind("gamma", "tok-abcd")).toBe("fake runs on alpha or beta keys, not gamma");
  expect(kind("alpha", "nope")).toBe("not a fake key");
});

test("what a match gives is its own: changing it changes no declaration", () => {
  const found = keyUse(harness, "alpha", "tok-abcd");
  if ("problem" in found) throw new Error(found.problem);
  found.env.ALPHA = "changed";
  found.wire[0]!.target.host = "elsewhere.example.com";
  expect(harness.keys[0]!.env).toEqual({ ALPHA: "household-alpha" });
  expect(harness.keys[0]!.wire[0]!.target.host).toBe("api.example.com");
});

test("a dialog waits its harness's own limit less the margin, never less than the minimum; without a finite limit, as long as Household likes", () => {
  expect(dialogLimit({})).toBeUndefined();
  expect(dialogLimit({ dialogWaitMs: 1_860_000 })).toBe(1_860_000 - DIALOG_MARGIN_MS);
  for (const short of [DIALOG_MARGIN_MS + DIALOG_MIN_WAIT_MS - 1, DIALOG_MARGIN_MS, 10_000, 0, -1]) expect(dialogLimit({ dialogWaitMs: short })).toBe(DIALOG_MIN_WAIT_MS);
  for (const none of [Number.NaN, Number.POSITIVE_INFINITY]) expect(dialogLimit({ dialogWaitMs: none })).toBeUndefined();
});
