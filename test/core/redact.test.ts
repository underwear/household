import { expect, test } from "bun:test";
import { householdSecrets, redactSecrets, redactValues, sanitizeDescription } from "../../src/core/redact";
import type { Household } from "../../src/core/household";

test("known values go, longest first, from 3 characters on, also URL-encoded and in base64", () => {
  expect(redactSecrets("key abcdef-123456 and abcdef-123456-long", ["abcdef-123456", "abcdef-123456-long"])).toBe("key [redacted] and [redacted]");
  expect(redactSecrets("pin 123 or 1234, not 12", ["123", "12"])).toBe("pin [redacted] or [redacted]4, not 12");
  const value = "p@ss/w:rd+é";
  for (const form of [encodeURIComponent(value), btoa(unescape(encodeURIComponent(value))), btoa(unescape(encodeURIComponent(value))).replace(/=+$/, "")]) {
    expect(redactSecrets(`sent ${form} there`, [value])).toBe("sent [redacted] there");
  }
  // Basic authentication's user:password, as householdSecrets lists it for an inbox.
  expect(redactSecrets(`Authorization: ${btoa("me:secret")}`, ["me:secret"])).toBe("Authorization: [redacted]");
});

test("what has a credential's shape goes, wherever it came from", () => {
  const cases: [string, string][] = [
    ["Authorization: Bearer abc.def-ghi_jkl", "Authorization: Bearer [redacted]"],
    ["https://user:hunter2@example.com/x", "https://[redacted]@example.com/x"],
    ["GET https://api.example.com/v1?access_token=abc123&page=2", "GET https://api.example.com/v1?[redacted]"],
    // A URL's query and fragment go whatever their names; its user goes with or without a password.
    ["poll https://feed.example/rss?x-private=abc#t=1 failed", "poll https://feed.example/rss?[redacted]#[redacted] failed"],
    ["clone https://ghtoken123@github.com/o/r.git", "clone https://[redacted]@github.com/o/r.git"],
    ["key=abc123&token=zzz in a body", "key=abc123&token=[redacted] in a body"],
    ["https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/getMe", "https://api.telegram.org/bot[redacted]/getMe"],
    ["token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl", "token [redacted]"],
    ["key sk-ant-api03-abcdefghijklmnopqrst", "key [redacted]"],
    ["xoxb-1234567890-abcdefghij and xapp-1-A0B1C2D3E4", "[redacted] and [redacted]"],
    ["ghp_abcdefghijklmnopqrstuvwxyz0123", "[redacted]"],
  ];
  for (const [text, redacted] of cases) expect(redactSecrets(text)).toBe(redacted);
  // Ordinary error text is left as it is.
  const plain = "ENOENT: no such file or directory, open '/state/household/x.json' (code 2); invalid token provided";
  expect(redactSecrets(plain)).toBe(plain);
});

test("household.yaml's credentials: keys, workspace secrets, channel tokens, what inboxes poll with", () => {
  const household = {
    keys: [{ name: "k", provider: "anthropic", value: "sk-key-value" }],
    houses: [{
      name: "work", network: { allow: [] }, pets: [], people: { owners: [] },
      secrets: [{ name: "gh", value: "secret-value" }],
      channels: [{ kind: "telegram", token: "bot-token", chat: "1", pets: [] }, { kind: "slack", token: "xoxb-token", appToken: "xapp-token", chat: "T:D", pets: [] }],
      inboxes: [
        { source: { kind: "telegram-bot", token: "123:inbox-token" } },
        { source: { kind: "rss", url: "https://feed.example", headers: { authorization: "Bearer header-token" } } },
        { source: { kind: "imap", username: "me", password: "mail-password" } },
      ],
    }],
  } as unknown as Household;
  expect(householdSecrets(household).sort()).toEqual([
    "123:inbox-token", "Bearer header-token", "bot-token", "header-token", "mail-password", "me:mail-password", "secret-value", "sk-key-value", "xapp-token", "xoxb-token",
  ].sort());
});

test("a provider's description is made fit to show: one line, no controls, short, no credential shapes", () => {
  expect(sanitizeDescription("Bad Request:\n can't parse\u202e entities\u0000 at https://x.example/?token=abc")).toBe("Bad Request: can't parse entities at https://x.example/?[redacted]");
  expect(sanitizeDescription("x".repeat(400))).toHaveLength(300);
});

test("a configured value that is part of a URL's shape (its scheme, a query delimiter) cannot hide the URL's credentials", () => {
  // Before: the value went first, the URL lost its `https://` or its `?`, and its query was left as it was.
  expect(redactSecrets("GET https://api.example/v1?token=abc123", ["https"])).toBe("GET [redacted]://api.example/v1?[redacted]");
  expect(redactSecrets("GET https://api.example/v1?token=abc123", ["/v1?"])).toBe("GET https://api.example[redacted][redacted]");
  expect(redactSecrets("clone https://me:pw@host.example/r?k=v", ["://"])).toBe("clone https[redacted][redacted]@host.example/r?[redacted]");
  for (const value of ["https", "/v1?", "://", "?token="]) expect(redactSecrets("GET https://api.example/v1?token=abc123", [value])).not.toContain("abc123");
});

test("redactValues masks once, from the text as given: a marker it puts in is never looked into; one the text had is text like any other", () => {
  expect(redactValues("x abc x", ["abc", "a"], "[redacted]", 1)).toBe("x [redacted] x");
  expect(redactValues("[redacted] e", ["e"], "[redacted]", 1)).toBe("[r[redacted]dact[redacted]d] [redacted]");
});

test("redactValues takes out known values and their encoded forms only", () => {
  expect(redactValues(`x ${encodeURIComponent("a b/c")} ${btoa("a b/c")} https://h/?q=1`, ["a b/c"])).toBe("x [redacted] [redacted] https://h/?q=1");
});

test("a value with no URL encoding (a lone surrogate, as an inbox password may hold) is still taken out, and nothing throws", () => {
  const value = "pw\uD800tail";
  expect(() => encodeURIComponent(value)).toThrow(); // what used to take the whole log line down
  const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(value)));
  expect(redactSecrets(`login with ${value} (${base64}) failed`, [value])).toBe("login with [redacted] ([redacted]) failed");
  const household = { keys: [], houses: [{ name: "work", channels: [], inboxes: [{ source: { kind: "imap", username: "me", password: value } }] }] } as unknown as Household;
  expect(redactSecrets(`as me:${value}`, householdSecrets(household))).toBe("as [redacted]");
});

test("a value with lone surrogates is masked in its normalized form too, as is and URL-encoded", () => {
  const value = "pw\uD800tail", normalized = value.toWellFormed();
  expect(normalized).toBe("pw\uFFFDtail");
  expect(redactSecrets(`got ${normalized} and ${encodeURIComponent(normalized)} back`, [value])).toBe("got [redacted] and [redacted] back");
});
