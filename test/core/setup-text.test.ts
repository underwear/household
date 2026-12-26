import { expect, test } from "bun:test";
import { guideLine, httpsPage, providerSetups, setupLine, signinWords } from "../../src/core/setup-text";

/*
 * Plugin-declared setup words (p6-design.md §2.2, the P6.1c review): printable text on one line, capped, links to
 * https pages only, checked where the plugin host takes them.
 */

const setup = (fields: Record<string, unknown> = {}, key: Record<string, unknown> = {}) => [{
  provider: "echo", label: "Echo", description: "Your bots run Echo.",
  keys: [{ id: "echo-key", label: "Echo key", description: "A key.", name: "echo", steps: ["Open [the console](https://console.echo-fixture.net/keys).", "Run `echo key`, then **paste** it."], field: "Key", placeholder: "echo-k-…", prefix: "echo-k-", wrong: "Not an Echo key.", ...key }],
  ...fields,
}];

test("a declared setup passes as it is", () => {
  expect(providerSetups(setup(), "setup")).toEqual({ setup: setup() as never });
});

test.each([
  ["a control character", setup({ label: "Echo\u001b[31m" }), "setup.0.label: must be printable text on one line"],
  ["a line break", setup({ description: "two\nlines" }), "setup.0.description: must be printable text on one line"],
  ["a bidi override", setup({}, { label: "Key\u202e" }), "must be printable text on one line"],
  ["a line separator", setup({}, { wrong: "a\u2028b" }), "must be printable text on one line"],
  ["too long", setup({ description: "x".repeat(401) }), "setup.0.description"],
  ["an http link", setup({}, { steps: ["Open [it](http://console.echo-fixture.net)."] }), "may link only to https pages"],
  ["a javascript link", setup({}, { steps: ["Open [it](javascript:alert(1))."] }), "may link only to https pages"],
  ["a relative link", setup({}, { steps: ["Open [it](/keys)."] }), "may link only to https pages"],
  ["a link with a user", setup({}, { steps: ["Open [it](https://user:pw@echo-fixture.net)."] }), "may link only to https pages"],
  ["a bare http address", setup({}, { steps: ["Go to http://echo-fixture.net now."] }), "may link only to https pages"],
  ["an unknown field", setup({ html: "<b>x</b>" }), "\"html\" is not something setup reads"],
  ["a key name that is none", setup({}, { name: "Echo Key" }), "a key's name is lower-case letters"],
  ["too many steps", setup({}, { steps: Array.from({ length: 13 }, () => "Step.") }), "steps"],
])("refused: %s", (_what, value, words) => {
  const result = providerSetups(value, "setup");
  expect("problem" in result ? result.problem : "accepted").toContain(words);
});

test("lines, guide lines and pages each on their own", () => {
  expect(setupLine(10).safeParse("  ok  ").data).toBe("ok");
  expect(setupLine(3).safeParse("long").success).toBe(false);
  expect(guideLine(100).safeParse("See https://echo-fixture.net/x and [y](https://echo-fixture.net/y).").success).toBe(true);
  expect(httpsPage("https://echo-fixture.net/help")).toBe(true);
  for (const page of ["http://echo-fixture.net", "https://", "https://a b", "ftp://x", "https://echo-fixture.net/(x)"]) expect(httpsPage(page)).toBe(false);
});

test("a source's sign-in words: its help an https page, its about lines plain sentences", () => {
  expect(signinWords({ setup: { description: "Sign in.", keyName: "echo", help: "https://echo-fixture.net/help" }, about: ["Plain words."] }, "source")).toEqual({ setup: { description: "Sign in.", keyName: "echo", help: "https://echo-fixture.net/help" }, about: ["Plain words."] });
  expect(signinWords({ setup: { description: "Sign in.", keyName: "echo", help: "http://echo-fixture.net/help" } }, "source")).toEqual({ problem: "source.setup.help: must be an https page" });
  expect(signinWords({ about: ["a\u0007b"] }, "source")).toEqual({ problem: "source.about.0: must be printable text on one line" });
  expect(signinWords({ about: Array.from({ length: 7 }, () => "x") }, "source")).toMatchObject({ problem: expect.stringContaining("source.about") });
});
