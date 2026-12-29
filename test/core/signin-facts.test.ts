import { expect, test } from "bun:test";
import { checkSignin, HIDDEN_FIELD, legacyGeneratedNote, pinnedLink, signinDisplay, signinFactsProblem, signinMarker } from "../../src/core/signin-facts";
import { CODE, FIXTURE_FACTS, LINK, pair } from "../app/signin-kit";

/*
 * C0 with the final check's H1 and H4 (p68-design.md §3.5, §2.3): a sign-in's answer checked before anything is staged
 * or reset; the owner-only display checked again as it is shown; the link by its pin.
 */

const echo = { code: CODE, secrets: [], prefixes: [FIXTURE_FACTS.marker.prefix] };

test("the fixture's facts are well formed, and its marker parses only its own shape", () => {
  expect(signinFactsProblem(FIXTURE_FACTS)).toBeUndefined();
  const marker = signinMarker(FIXTURE_FACTS);
  expect(marker.account("fixture-signin:org-a")).toBe("org-a");
  expect(marker.account("fixture-signin:org a")).toBeUndefined();
  expect(marker.account("other:org-a")).toBeUndefined();
});

test("C0: exactly its files, each text within its bound and of its schema; an account of the marker's shape; a plan it may say", () => {
  expect(checkSignin(FIXTURE_FACTS, { files: pair("org-a"), account: "org-a", plan: "pro" }, echo)).toMatchObject({ account: "org-a", plan: "pro" });
  const refused = (given: unknown) => ("refused" in (checkSignin(FIXTURE_FACTS, given as never, echo) as object) ? (checkSignin(FIXTURE_FACTS, given as never, echo) as { refused: string }).refused : "accepted");
  expect(refused({ files: { ...pair("org-a"), "extra.json": "{}" }, account: "org-a" })).toBe("malformed");
  expect(refused({ files: { "credentials.json": pair("org-a")["credentials.json"] }, account: "org-a" })).toBe("malformed");
  expect(refused({ files: { ...pair("org-a"), "credentials.json": "x".repeat(20_000) }, account: "org-a" })).toBe("malformed");
  expect(refused({ files: { ...pair("org-a"), "credentials.json": "{\"token\":\"a\u0000\",\"refresh\":\"b\"}" }, account: "org-a" })).toBe("malformed");
  // H1: the schema of each file (an empty credentials file passes no bound or digest check alone).
  expect(refused({ files: { ...pair("org-a"), "credentials.json": "{}" }, account: "org-a" })).toBe("malformed");
  expect(refused({ files: pair("org-a"), account: "org a" })).toBe("account");
  expect(refused({ files: pair("org-a"), account: "org-a", plan: "enterprise" })).toBe("plan");
  // H1: the metadata derived from, and cross-checked against, the checked account.
  expect(refused({ files: pair("org-b"), account: "org-a" })).toBe("mismatch");
  expect(refused({ files: { ...pair("org-a"), "account.json": "{\"account\":\"org-b\"}" }, account: "org-a" })).toBe("mismatch");
  expect(refused(undefined)).toBe("malformed");
});

test("H4: a reflected account id (the code, a part of it, or a token of its own files) is refused before anything is staged", () => {
  const files = (account: string) => pair(account);
  // The code's first component without its `#`, in the account (it would go into household.yaml's marker).
  expect(checkSignin(FIXTURE_FACTS, { files: files("CODE-abcdefgh"), account: "CODE-abcdefgh" }, echo)).toEqual({ refused: "echo" });
  // Six characters of it are enough for the account (a field is hidden at four).
  expect(checkSignin(FIXTURE_FACTS, { files: files("x-345678-y"), account: "x-345678-y" }, echo)).toEqual({ refused: "echo" });
  // The state part alone.
  expect(checkSignin(FIXTURE_FACTS, { files: files("state1"), account: "state1" }, echo)).toEqual({ refused: "echo" });
  // A run of the canonical file's own token.
  const token = "tok-SECRETSECRET-0123456789abcdefghij";
  expect(checkSignin(FIXTURE_FACTS, { files: pair("SECRETSECRET", token), account: "SECRETSECRET" }, echo)).toEqual({ refused: "echo" });
});

test("H4: the owner-facing fields that fail the display check are left out of what is kept (the safe projection, persisted)", () => {
  const meta = (extra: Record<string, unknown>) => {
    const checked = checkSignin(FIXTURE_FACTS, { files: pair("org-a", undefined, extra), account: "org-a" }, echo);
    if ("refused" in checked) throw new Error(checked.refused);
    return JSON.parse(checked.files["account.json"]!) as Record<string, unknown>;
  };
  expect(meta({})).toEqual({ account: "org-a", email: "owner@example.org", orgName: "Example Org" });
  // The code split between the email's local part and the org name, four characters each: both left out.
  expect(meta({ email: "CODE@example.org", orgName: "x abcd y" })).toEqual({ account: "org-a" });
  // A token-shaped run, a key's prefix, or not an email's shape.
  expect(meta({ orgName: "A0123456789abcdefghijklmnopqrstu" })).toEqual({ account: "org-a", email: "owner@example.org" });
  expect(meta({ orgName: "see fixture-signin:org-b" })).toEqual({ account: "org-a", email: "owner@example.org" });
  expect(meta({ email: "not an email" })).toEqual({ account: "org-a", orgName: "Example Org" });
  expect(meta({ email: 42 })).toEqual({ account: "org-a", orgName: "Example Org" });
});

test("the display checks each field again as it is shown: (hidden) when it fails, nothing when the file names another account", () => {
  const text = JSON.stringify({ account: "org-a", email: "owner@example.org", orgName: "Org abcdefghij0123456789ABCDEFGHIJ" });
  expect(signinDisplay(FIXTURE_FACTS, text, "org-a", { secrets: [], prefixes: [] })).toEqual({ email: "owner@example.org", orgName: HIDDEN_FIELD });
  expect(signinDisplay(FIXTURE_FACTS, JSON.stringify({ account: "org-a", email: "CODE-abc@x.org" }), "org-a", { code: CODE, secrets: [], prefixes: [] })).toEqual({ email: HIDDEN_FIELD });
  expect(signinDisplay(FIXTURE_FACTS, text, "org-b", { secrets: [], prefixes: [] })).toEqual({});
  expect(signinDisplay(FIXTURE_FACTS, "not json", "org-a", { secrets: [], prefixes: [] })).toEqual({});
});

test("the link by its pin: exactly one, its origin, path and parameters", () => {
  expect(pinnedLink(FIXTURE_FACTS, `Open ${LINK} now`)).toEqual({ url: LINK });
  expect(pinnedLink(FIXTURE_FACTS, `${LINK} ${LINK}`)).toHaveProperty("problem");
  expect(pinnedLink(FIXTURE_FACTS, "no link")).toHaveProperty("problem");
  expect(pinnedLink(FIXTURE_FACTS, LINK.replace("login.", "evil."))).toHaveProperty("problem");
  expect(pinnedLink(FIXTURE_FACTS, LINK.replace("/authorize", "/other"))).toHaveProperty("problem");
  expect(pinnedLink(FIXTURE_FACTS, LINK.replace("fixture-client", "other"))).toHaveProperty("problem");
  expect(pinnedLink(FIXTURE_FACTS, `${LINK}&client_id=fixture-client`)).toHaveProperty("problem");
  expect(pinnedLink(FIXTURE_FACTS, LINK.replace("&state=s1", ""))).toHaveProperty("problem");
  expect(pinnedLink(FIXTURE_FACTS, LINK.replace("https://", "https://user@"))).toHaveProperty("problem");
});

test("M4: a note an older release generated from the provider's answer is told apart from an owner's", () => {
  expect(legacyGeneratedNote(FIXTURE_FACTS, "Fixture account owner@example.org (Example Org)")).toBe(true);
  expect(legacyGeneratedNote(FIXTURE_FACTS, "my work key")).toBe(false);
  expect(legacyGeneratedNote(FIXTURE_FACTS, undefined)).toBe(false);
});
