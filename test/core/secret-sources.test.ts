import { describe, expect, test } from "bun:test";
import { describedSourceProblem, isSourceManaged, refKey, sourceContributionsProblem, sourceHeaderProblem, sourceMarker, sourceMarkerOf, sourceRefOf, sourceValueProblem, SOURCE_VALUE_MAX } from "../../src/core/secret-sources";
import { hostsOutside, type Secret } from "../../src/core/secrets";
import { ScoutSecretAccess } from "../../src/app/scout-secret-access";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { configSchemas } from "../../src/infra/config-schema";

/*
 * p4-design.md §5.2's static rules: the marker (only a value with its prefix is a source's; a literal never is), the
 * header restriction on parse, what a published value may be, what a source must describe and give.
 */

describe("the marker", () => {
  test("household-source:<source>:<account> names a source and an account; anything else is not a source's", () => {
    expect(sourceMarker("household-source:github-app:12345")).toEqual({ source: "github-app", account: "12345" });
    expect(sourceMarker("household-source:vault:acct:with:colons")).toEqual({ source: "vault", account: "acct:with:colons" });
    expect(sourceMarkerOf("vault", "acct-1")).toBe("household-source:vault:acct-1");
    // A personal token is a literal, whatever it looks like: never a marker.
    for (const literal of ["ghp_0123456789abcdef", "github_pat_11AAA_household-source:x:y", " household-source:vault:a", "Household-Source:vault:a"]) {
      expect(isSourceManaged(literal)).toBe(false);
      expect(sourceMarker(literal)).toBeUndefined();
    }
    // A marker Household can't read is still a source's (never filled), not a literal.
    for (const odd of ["household-source:", "household-source:vault", "household-source:Vault:a", "household-source:vault:", "household-source:a:b c"]) {
      expect(isSourceManaged(odd)).toBe(true);
      expect(sourceMarker(odd)).toBeUndefined();
    }
  });
});

describe("the header restriction (on parse)", () => {
  const parse = (header: string | undefined, value = "household-source:vault:acct-1") => {
    const household = { version: 4, houses: { work: { secrets: { gh: { value, hosts: ["api.vault-fixture.com"], env: "GH_TOKEN", ...(header ? { header } : {}) } }, pets: {}, network: { allow: [] } } } };
    return configSchemas([]).householdFile.safeParse(household);
  };
  test("a source's secret goes in authorization (the default) or x-api-key only; never host, cookie or a proxy's", () => {
    expect(parse(undefined).success).toBe(true);
    expect(parse("authorization").success).toBe(true);
    expect(parse("X-API-Key").success).toBe(true);
    for (const header of ["host", "cookie", "proxy-authorization", "x-forwarded-for", "x-custom-token"]) {
      const result = parse(header);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain("a secret whose value comes from a credential source goes in authorization or x-api-key only");
    }
    // A literal secret keeps every header it had: nothing changes for a personal token.
    for (const header of ["x-custom-token", "cookie", "private-token"]) expect(parse(header, "ghp_literal-personal-token").success).toBe(true);
    expect(sourceHeaderProblem("ghp_literal", "cookie")).toBeUndefined();
    expect(sourceHeaderProblem("household-source:vault:a", " Authorization ")).toBeUndefined();
  });
});

test("a published value: a token a header can carry, never empty, a marker, or with spaces or line breaks", () => {
  expect(sourceValueProblem("ghs_0123456789abcdef")).toBeUndefined();
  expect(sourceValueProblem("x".repeat(SOURCE_VALUE_MAX))).toBeUndefined();
  for (const bad of ["", "short", "two words", "line\r\nX-Injected: 1", "tab\there", "x".repeat(SOURCE_VALUE_MAX + 1), "household-source:vault:a", "é-not-ascii", 42, undefined]) expect(sourceValueProblem(bad)).toBeDefined();
});

test("a scout never uses a source's secret: allowed for scouts or not, it is not eligible (a literal one is, once allowed)", () => {
  const secret = (value: string): Secret => ({ name: "gh", value, hosts: [{ host: "api.vault-fixture.com", port: 443 }], header: "authorization", env: "GH" });
  for (const [value, verdict] of [["ghp_literal-token", { ok: true }], ["household-source:vault:acct-1", { ok: false, reason: "gh comes from a credential source, which scouts never use" }]] as const) {
    const access = new ScoutSecretAccess(new SqliteStore(":memory:"));
    access.set("work", secret(value), true);
    expect(access.eligible("work", "gh", secret(value))).toEqual(verdict);
  }
});

describe("what a source describes and gives", () => {
  const hosts = { browserHosts: [], pasteRedirects: [] };
  const right = { id: "vault", label: "Vault", target: "secret", connect: [{ kind: "form", label: "Add an account" }] };
  test("described: an id, a label, the secret target, at most four flows each with what its manifest names", () => {
    expect(describedSourceProblem(right, hosts)).toBeUndefined();
    expect(describedSourceProblem({ ...right, connect: [] }, hosts)).toBeUndefined();
    expect(describedSourceProblem({ ...right, label: "" }, hosts)).toBe("its credential source vault needs a label of one short line");
    expect(describedSourceProblem({ ...right, target: "key" }, hosts)).toBe('its credential source vault\'s target is "secret": its values fill workspace secrets');
    expect(describedSourceProblem({ ...right, connect: [{ kind: "oauth", label: "Sign in" }] }, hosts)).toBe("its credential source vault sends the owner's browser to a sign-in page without naming its hosts (household.connect.browserHosts)");
    expect(describedSourceProblem({ ...right, connect: [right.connect[0], right.connect[0]] }, hosts)).toBe("its credential source vault has two form flows");
    expect(describedSourceProblem({ label: "x" }, hosts)).toBe("a credential source it describes has no id");
  });
  test("given: one for each described source, with accounts(), keep() and its flows' handlers", () => {
    const fn = () => undefined;
    const given = { id: "vault", accounts: fn, keep: fn, flows: { form: { submit: fn } } };
    expect(sourceContributionsProblem([given], [right as never])).toBeUndefined();
    expect(sourceContributionsProblem({}, [right as never])).toBe("its credential sources contribution is not a list");
    expect(sourceContributionsProblem([], [right as never])).toBe("it describes its credential source vault but does not contribute it");
    expect(sourceContributionsProblem([{ ...given, id: "other" }], [right as never])).toBe("it contributes a credential source it did not describe");
    expect(sourceContributionsProblem([given, given], [right as never])).toBe("it contributes its credential source vault twice");
    expect(sourceContributionsProblem([{ ...given, keep: undefined }], [right as never])).toBe("its credential source vault needs keep()");
    expect(sourceContributionsProblem([{ ...given, accounts: 5 }], [right as never])).toBe("its credential source vault needs accounts()");
    expect(sourceContributionsProblem([{ ...given, flows: {} }], [right as never])).toBe("its credential source vault's form flow needs submit()");
  });
});

test("the hosts a source gives no values for, compared as endpoints: an explicit default port is the same host, another port is not", () => {
  const declared = ["api.github.com", "github.com"];
  expect(hostsOutside(["api.github.com:443", "GitHub.com"], declared)).toEqual([]);
  expect(hostsOutside(["api.github.com:8443", "raw.githubusercontent.com"], declared)).toEqual(["api.github.com:8443", "raw.githubusercontent.com"]);
});


test("a ref is a secret's or a key's (p6-design.md §4.2): each read back in its own shape, each keyed apart, never one for the other", () => {
  expect(sourceRefOf({ target: "key", key: "claude", account: "org-1" })).toEqual({ target: "key", key: "claude", account: "org-1" });
  expect(sourceRefOf({ target: "secret", house: "work", secret: "gh", account: "7" })).toEqual({ target: "secret", house: "work", secret: "gh", account: "7" });
  // Only its own fields: anything else a plugin hands back is dropped.
  expect(sourceRefOf({ target: "key", key: "claude", account: "org-1", house: "work" })).toEqual({ target: "key", key: "claude", account: "org-1" });
  for (const raw of [{ target: "key", account: "org-1" }, { target: "key", key: 1, account: "org-1" }, { target: "key", key: "claude" }, { target: "secret", key: "claude", account: "7" }, { target: "other", key: "claude", account: "7" }, null, "key"]) expect(sourceRefOf(raw)).toBeUndefined();
  // A key named like a workspace's secret is another ref, even of a workspace named "key" (its line is no workspace's name).
  expect(refKey("s", { target: "key", key: "gh", account: "7" })).not.toBe(refKey("s", { target: "secret", house: "key", secret: "gh", account: "7" }));
});
