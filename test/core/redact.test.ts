import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { chatSecrets, householdSecrets, redactProviderText, redactSecrets, redactValues, sanitizeDescription, secretMemory, valuesRedactor } from "../../src/core/redact";
import type { Household } from "../../src/core/household";
import type { ChannelKindSpec } from "../../src/core/channels";
import { credentialName, credentialShaped } from "../../src/core/house-inboxes";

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
    // A key as a provider prints it back, masked in the middle.
    ["Incorrect API key provided: sk-qa12f**********3333. You can find it", "Incorrect API key provided: [redacted]. You can find it"],
    ["key sk-proj-…wxyz refused", "key [redacted] refused"],
    ["key sk-abc...wxyz refused", "key [redacted] refused"],
    ["token ab12****cd34 refused", "token [redacted] refused"],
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
      channels: [{ kind: "telegram", token: "bot-token", chat: "1", pets: [] }, { kind: "slack", token: "xoxb-token", fields: { appToken: "xapp-token" }, chat: "T:D", pets: [] }],
      inboxes: [
        { source: { kind: "telegram-bot", token: "123:inbox-token" } },
        { source: { kind: "rss", url: "https://feed.example", headers: { authorization: "Bearer header-token" } } },
        { source: { kind: "imap", username: "me", password: "mail-password" } },
      ],
    }],
  } as unknown as Household;
  expect(householdSecrets(household, knownChannelKinds()).sort()).toEqual([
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
  expect(redactSecrets(`as me:${value}`, householdSecrets(household, knownChannelKinds()))).toBe("as [redacted]");
});

test("a value with lone surrogates is masked in its normalized form too, as is and URL-encoded", () => {
  const value = "pw\uD800tail", normalized = value.toWellFormed();
  expect(normalized).toBe("pw\uFFFDtail");
  expect(redactSecrets(`got ${normalized} and ${encodeURIComponent(normalized)} back`, [value])).toBe("got [redacted] and [redacted] back");
});

test("redactSecrets takes a masked key whole, before the whole-key rule could leave its end", () => {
  expect(redactSecrets("key sk-proj-AbCdEfGhIjKlMnOp****_x-y9 refused")).toBe("key [redacted] refused");
});

const HIDDEN = "Its message may have quoted part of a key, so it is not shown.";

test("a provider's text that echoes any part of a stored key, or a key's shape, is hidden whole; only a documented code is kept", () => {
  // The keys each case echoes, stored as Household stores them.
  const stored = ["sk-qa12fAbCdEfGhIjKlMnOpQrStUvWxYz3333", "sk-proj-AbCdEfGhIjKlMnOp12_x-y9", "zq81-ABCDEFGH-x7w2", "ab12EfGh5678Ij90cd34",
    "AbCd1234EfGh5678W+X/9=", "Ab3dEf9hJkLm0123a_Z9", "AKIAIOSFODNN7EXAMPLE", "Zz9988Yy7766Xx55A1b:", "Qr5599887766Ef12/3456"];
  const leaks = [
    "unexpected status 401 Unauthorized: Incorrect API key provided: sk-qa12f**************************3333. You can find your API key at https://platform.openai.com/account/api-keys.",
    "unexpected status 401 Unauthorized: invalid x-api-key qa12f…3333 (key refused)",
    "Incorrect API key provided: sk-proj-AbCdEfGhIjKlMnOp************_x-y9.",
    "invalid key zq81…x7w2", "key sk-proj-…wxyz refused", "key sk-abc...wxyz refused", "token ab12****cd34 refused",
    "refused key AbCd…W+X/9 here", "and AbCd...W+X/9.", "key ending …8W+X/9= refused",
    "key:AbCd…W+X/9: invalid", "key=Ab3dEf9h...a_Z9", "x-api-key:Ab3d…a_Z9", "credential:AKIAIOSFODNN7 rejected",
    "GET https://x.example/v1/AKIAIOSFODNN7/foo refused", "https://example.test/AbCd****W+X/9", "AbCd****W+X/9", "…A1b:",
    "key:AbCd…W+X/9:invalid", "key sk-proj-AbCd•••• refused", "Qr55****12/3456",
  ];
  for (const text of leaks) expect([text, redactProviderText(text, stored).endsWith(HIDDEN)]).toEqual([text, true]);
  expect(redactProviderText(leaks[0]!, stored)).toBe(`The model provider refused the request (HTTP 401). ${HIDDEN}`);
  expect(redactProviderText("Incorrect API key provided: sk-abc_de****wxyz (status 401, code invalid_api_key)", [])).toBe(`The model provider refused the request (HTTP 401, invalid_api_key). ${HIDDEN}`);
  // Never a word of the text: one that is no documented code is left out.
  const said = redactProviderText("status 401: key sk-ab12****cd34 for my_plain_secret, quiet_orchid", []);
  expect(said).toBe(`The model provider refused the request (HTTP 401). ${HIDDEN}`);
});

test("a provider's text that echoes no stored key stays as it is, whole stored values still taken out", () => {
  // Stored values none of these texts holds a piece of (a sign-in's marker is no credential-shaped value).
  const stored = ["codex-chatgpt:4f1c2a9e-7b3d-4c11-9e2f-0a1b2c3d4e5f", "Qm7Xk2Lp9Wv4Rt8Zs1Bn", "AKIAIOSFODNN7EXAMPLE", "Bearer hdr-0123456789abcdef"];
  const readable = [
    "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 6:42 PM.",
    "Model **GPT-4** is not available in this workspace", "Loading…done", "Connection reset...retrying",
    "No files matched src/**/config.json", "Provider returned 429…retry-after=120", "**Error**: context_length_exceeded",
    "status…401 Unauthorized", "Retrying...", "retry at 12:30:45.", "code=4096 returned", "model=gpt-5 is not available",
  ];
  for (const text of readable) expect(redactProviderText(text, stored)).toBe(text);
  expect(redactProviderText("bad value secret-thing", ["secret-thing"])).toBe("bad value [redacted]");
});

test("pieces come only from a stored value's credential part, letters and digits both: never a query's name, a user name; an echo of the part still goes", () => {
  const household = { keys: [], houses: [{ name: "work", channels: [], secrets: [], inboxes: [
    { source: { kind: "rss", url: "https://feed.example/rss?access_token=a8f3k2m9q7w1e5r4" } },
    { source: { kind: "imap", username: "support_team", password: "Xy7pQ2rT9wLm" } },
  ] }] } as unknown as Household;
  const stored = householdSecrets(household, knownChannelKinds());
  for (const text of ["status 403: You do not have access to the model gpt-5. code model_not_found", "Model gpt-5-codex not supported", "user support_team has no seat"]) {
    expect(redactProviderText(text, stored)).toBe(text);
  }
  for (const text of ["status 401: invalid token a8f3k2m9…", "login rejected for Xy7pQ2rT9wLm", "bad token …q7w1e5r4", "wrong password Xy7p****"]) {
    expect([text, redactProviderText(text, stored).endsWith(HIDDEN)]).toEqual([text, true]);
  }
});

test("an echo of a stored key's percent-encoded form is found as well", () => {
  expect(redactProviderText("rejected key=…W%2BX%2F9", ["AbCd1234EfGh5678W+X/9"])).toEndWith(HIDDEN);
});

test("a stored value with no percent-encoding (a lone surrogate) breaks nothing: other text is kept, an echo of another key still goes", () => {
  const stored = ["pass\uD800word-12345678", "AbCd1234EfGh5678W+X/9"];
  expect(redactProviderText("status 429: rate limit reached, try again later", stored)).toBe("status 429: rate limit reached, try again later");
  expect(redactProviderText("status 401: key AbCd…W+X/9 rejected", stored)).toEndWith(HIDDEN);
  expect(redactProviderText("status 401: password pass\uD800word-1234… rejected", stored)).toEndWith(HIDDEN);
});

test("what the web chat masks: credential-like values only, 8 characters or more, no header that names no credential", () => {
  const household = {
    keys: [{ name: "k", provider: "anthropic", value: "sk-key-value-123" }, { name: "short", provider: "x", value: "1234" }],
    houses: [{
      name: "work", network: { allow: [] }, pets: [], people: { owners: [] },
      secrets: [{ name: "gh", value: "secret-value" }, { name: "pin", value: "the" }],
      channels: [{ kind: "telegram", token: "123456:bot-token", chat: "1", pets: [] }],
      inboxes: [{ source: { kind: "rss", url: "https://feed.example", headers: { "User-Agent": "Household", Accept: "application/json", "X-Api-Key": "header-key-123", Authorization: "Bearer header-token" } } }],
    }],
  } as unknown as Household;
  expect(chatSecrets(household, knownChannelKinds(), ["scout-approved-value", "short"]).sort()).toEqual([
    "123456:bot-token", "Bearer header-token", "header-key-123", "header-token", "scout-approved-value", "secret-value", "sk-key-value-123",
  ].sort());
  // The logs keep masking every header and every length.
  expect(householdSecrets(household, knownChannelKinds())).toEqual(expect.arrayContaining(["Household", "application/json", "1234", "the"]));
  // So ordinary words and numbers stay.
  const redact = valuesRedactor(chatSecrets(household, knownChannelKinds()));
  for (const text of ["Order #12345 shipped", "Household is up", "Accept: application/json", "the end"]) expect(redact(text)).toBe(text);
  expect(redact("key sk-key-value-123")).toBe("key [redacted]");
});

test("redactValues takes any number of values of any size", () => {
  const big = Array.from({ length: 12 }, (_, index) => `-----BEGIN KEY-----\n${String.fromCharCode(65 + index).repeat(5000)}\n-----END KEY-----`);
  expect(redactValues(`a ${big[3]} b ${big[11]}`, big)).toBe("a [redacted] b [redacted]");
  // Overlapping values: the longest at the earliest place, once.
  expect(redactValues("xabcdex", ["abc", "bcde", "abcd"], "#", 1)).toBe("x#ex");
});

test("the web chat masks an inbox URL's credentials only: never a search, a setting, a sort, a slug, a fragment or a user name", () => {
  const household = {
    keys: [], houses: [{
      name: "work", network: { allow: [] }, pets: [], people: { owners: [] }, channels: [],
      inboxes: [
        { source: { kind: "rss", url: "https://hnrss.org/newest?q=machine-learning&points=100" } },
        { source: { kind: "json", url: "https://api.open-meteo.com/v1/forecast?latitude=41.39&longitude=2.17&timezone=Europe/Madrid&current=temperature_2m" } },
        { source: { kind: "json", url: "https://api.example.com/v1/items?sort=created_at&since=2024-01-01&region=us-east-1" } },
        { source: { kind: "rss", url: "https://blog.example.com/blog/my-long-article-category-feed/rss.xml#latest-posts" } },
        { source: { kind: "json", url: "https://feeduser:feedpass99@feeds.example.com/u/a8f3k2m9q7x1z5w4v6b0/items?api_key=Zk81mQpL02xx&page=2&auth=true" } },
        { source: { kind: "rss", url: "https://handle-only-user@feeds.example.com/rss" } },
        { source: { kind: "rss", url: "https://gitlab.example.com/group/project.atom?feed_token=glft-Ab12Cd34Ef56Gh78" } },
        { source: { kind: "rss", url: "https://www.reddit.com/.rss?feed=0a1b2c3d4e5f60718293a4b5c6d7e8f9&user=someone" } },
        { source: { kind: "json", url: "https://api.openweathermap.org/data/2.5/weather?q=Madrid&appid=9f8e7d6c5b4a39281706f5e4d3c2b1a0" } },
        { source: { kind: "rss", url: "https://api.pinboard.in/v1/posts/recent?auth_token=someone:A1B2C3D4E5F6A7B8C9D0" } },
        { source: { kind: "json", url: "https://s3.example.com/bucket/feed.json?access_key=AKIAIOSFODNN7EXAMPLE" } },
        { source: { kind: "json", url: "https://api.nytimes.example/svc/topstories.json?api-key=nyT1meskey2024" } },
      ],
    }],
  } as unknown as Household;
  const secrets = chatSecrets(household, knownChannelKinds());
  expect(secrets.sort()).toEqual([
    "0a1b2c3d4e5f60718293a4b5c6d7e8f9", "9f8e7d6c5b4a39281706f5e4d3c2b1a0", "AKIAIOSFODNN7EXAMPLE", "Zk81mQpL02xx", "a8f3k2m9q7x1z5w4v6b0",
    "feeduser:feedpass99", "feedpass99", "glft-Ab12Cd34Ef56Gh78", "nyT1meskey2024", "someone:A1B2C3D4E5F6A7B8C9D0",
  ].sort());
  const redact = valuesRedactor(secrets);
  for (const text of [
    "HN about machine-learning; 12°C in Europe/Madrid; deploy to us-east-1 since 2024-01-01",
    "order by created_at; read my-long-article-category-feed and #latest-posts", "page=2 and points=100", "thanks, feeduser and handle-only-user",
  ]) expect(redact(text)).toBe(text);
  expect(redact("key Zk81mQpL02xx, pass feedpass99, path a8f3k2m9q7x1z5w4v6b0, glft-Ab12Cd34Ef56Gh78")).toBe("key [redacted], pass [redacted], path [redacted], [redacted]");
});

test("an inbox header is a credential by its name, or by a token's shape; dates, versions and names stay shown", () => {
  const household = {
    keys: [], houses: [{
      name: "work", network: { allow: [] }, pets: [], people: { owners: [] }, channels: [],
      inboxes: [{ source: { kind: "json", url: "https://api.example.com/feed", headers: {
        "User-Agent": "Household feed reader", "X-GitHub-Api-Version": "2022-11-28", "Notion-Version": "2022-06-28", Prefer: "return=representation",
        "X-Client-Name": "Household", "X-Request-Source": "household-feed-2024",
        "X-Passcode": "pc-77881234", "X-JWT-Assertion": "eyJhbGciOiJIUzI1NiJ9.e30.abc12345", "X-Amz-Signature": "a1b2c3d4e5f6a7b8", Cookie: "session=s3ss10nvalue",
        "X-Custom": "Zq8Wv3Lx9Pk2Mn7Rt4",
      } } }],
    }],
  } as unknown as Household;
  expect(chatSecrets(household, knownChannelKinds()).sort()).toEqual(["Zq8Wv3Lx9Pk2Mn7Rt4", "a1b2c3d4e5f6a7b8", "eyJhbGciOiJIUzI1NiJ9.e30.abc12345", "pc-77881234", "session=s3ss10nvalue"].sort());
  const redact = valuesRedactor(chatSecrets(household, knownChannelKinds()));
  for (const text of ["Released on 2022-11-28 and 2022-06-28.", "Household is running", "Prefer return=representation", "household-feed-2024"]) expect(redact(text)).toBe(text);
});

test("credential shapes and names, as the web chat reads them: settings, timestamps and look-alike names stay shown", () => {
  const household = {
    keys: [], houses: [{
      name: "work", network: { allow: [] }, pets: [], people: { owners: [] }, channels: [],
      inboxes: [
        { source: { kind: "json", url: "https://api.example.com/v1/forecast?timezone=UTC%2B01%3A00&since=2024-01-01T00:00:00Z&q=when:24h%20news&sort_key=published_date" } },
        { source: { kind: "json", url: "https://api.example.com/feed?accessToken=Q7mZ2xP9kL4vT8nR&clientSecret=cs_9f8e7d6c5b4a3921" } },
        { source: { kind: "rss", url: "https://ghp_Ab12Cd34Ef56Gh78Ij90Kl12@raw.githubusercontent.com/o/r/main/feed.xml" } },
        { source: { kind: "json", url: "https://sk_live_51Hx9Kd2Lm8Pq4Rs:@api.stripe.example/v1/events" } },
        { source: { kind: "rss", url: "https://plainhandle@feeds.example.com/rss" } },
        { source: { kind: "rss", url: "https://github.com/k8s-at-home/k8s-at-home-charts/releases.atom" } },
        { source: { kind: "rss", url: "https://huggingface.example/openai/whisper-large-v3/feed?model=Llama-3.1-8B-Instruct&at=20240101T000000Z" } },
        { source: { kind: "json", url: "https://api.github.com/notifications", headers: {
          Accept: "application/vnd.github.v3+json", "X-Monkey": "banana split forever", "X-Auth-Email": "owner@example.com", "X-Session-Timezone": "Europe/Madrid",
          "X-Request-Id": "Bearer r3qu35t1d0000000",
        } } },
      ],
    }],
  } as unknown as Household;
  const secrets = chatSecrets(household, knownChannelKinds());
  expect(secrets.sort()).toEqual(["Bearer r3qu35t1d0000000", "Q7mZ2xP9kL4vT8nR", "cs_9f8e7d6c5b4a3921", "ghp_Ab12Cd34Ef56Gh78Ij90Kl12", "r3qu35t1d0000000", "sk_live_51Hx9Kd2Lm8Pq4Rs"].sort());
  const redact = valuesRedactor(secrets);
  for (const text of [
    "Meeting at 10:00 UTC+01:00, since 2024-01-01T00:00:00Z", "search when:24h news, sorted by published_date",
    "Accept application/vnd.github.v3+json", "owner@example.com in Europe/Madrid", "thanks, plainhandle", "banana split forever", "New release of k8s-at-home-charts", "whisper-large-v3 and Llama-3.1-8B-Instruct at 20240101T000000Z",
  ]) expect(redact(text)).toBe(text);
});

test("a credential's shape: tokens are, slugs, model names, timestamps and digests are not", () => {
  for (const token of [
    "ghp_Ab12Cd34Ef56Gh78Ij90Kl12", "sk_live_51Hx9Kd2Lm8Pq4Rs", "cs_9f8e7d6c5b4a3921", "Q7mZ2xP9kL4vT8nR", "123e4567-e89b-12d3-a456-426614174000",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl", "AKIAIOSFODNN7EXAMPLE", "0a1b2c3d4e5f60718293a4b5c6d7e8f9", "someone:A1B2C3D4E5F6A7B8C9D0",
  ]) expect([token, credentialShaped(token)]).toEqual([token, true]);
  for (const value of [
    "k8s-at-home-charts", "whisper-large-v3", "Llama-3.1-8B-Instruct", "Qwen2.5-Coder-32B-Instruct", "web3-react-starter", "python3-announcements.xml",
    "docs/v2/release-notes", "release-2024.01.05-rc1", "20240101T000000Z", "2024-01-01T00:00:00Z", "UTC+01:00", "household-feed-2024",
    "sha256:0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071", "MD5:0a1b2c3d4e5f60718293a4b5c6d7e8f9",
  ]) expect([value, credentialShaped(value)]).toEqual([value, false]);
});

test("a credential's name, by its words", () => {
  for (const name of [
    "Authorization", "Cookie", "X-Api-Key", "api_key", "apikey", "xapikey", "authkey", "subscriptionkey", "Ocp-Apim-Subscription-Key", "user_key", "userKey",
    "X-User-Token", "login_token", "id_token", "X-Id-Token", "accessToken", "clientSecret", "feed_token", "session_id", "X-Session-Id", "SessionId", "sessionid",
    "app_id", "appid", "pwd", "pw", "password", "X-Passcode", "X-JWT-Assertion", "X-Amz-Signature", "auth", "key", "code",
  ]) expect([name, credentialName(name)]).toEqual([name, true]);
  for (const name of [
    "primary_key", "partition_key", "X-Cache-Key", "sort_key", "X-Monkey", "X-Auth-Email", "X-Session-Timezone", "country_code", "User-Agent", "Accept", "X-Author", "timezone", "q",
  ]) expect([name, credentialName(name)]).toEqual([name, false]);
});

test("a secret field of a kind core has never heard of is a credential too, wherever its channel keeps it: masked in logs and in the web chat", () => {
  const spec: ChannelKindSpec = { kind: "pager-hook", platform: "pager", audience: "private", label: "Pager", description: "", chat: { key: "chat", label: "Hook" },
    fields: [{ key: "token", label: "Token", secret: true }, { key: "signingKey", label: "Signing key", secret: true }, { key: "region", label: "Region" }] };
  const kinds = new Map([...knownChannelKinds(), ["pager-hook", spec]]);
  const household = { keys: [], houses: [{ name: "work", channels: [{ kind: "pager-hook", token: "pager-token-0123456789", chat: "door", pets: [], fields: { signingKey: "pager-signing-key-0123456789", region: "eu-west-somewhere" } }] }] } as unknown as Household;
  expect(householdSecrets(household, kinds).sort()).toEqual(["pager-signing-key-0123456789", "pager-token-0123456789"]);
  expect(chatSecrets(household, kinds).sort()).toEqual(["pager-signing-key-0123456789", "pager-token-0123456789"]);
  expect(redactSecrets("signed with pager-signing-key-0123456789 in eu-west-somewhere", householdSecrets(household, kinds))).toBe("signed with [redacted] in eu-west-somewhere");
  // A kind this build lacks: its token alone, as before.
  expect(householdSecrets(household, knownChannelKinds())).toEqual(["pager-token-0123456789"]);
});

test("a log's memory of secrets keeps a value that went, forgets the one seen longest ago past its bound, never what is current", () => {
  const memory = secretMemory(3);
  expect(memory.with(["token-one"])).toEqual(["token-one"]);
  // Rotated: the old one is still taken out.
  expect(memory.with(["token-two"]).sort()).toEqual(["token-one", "token-two"]);
  memory.remember(["removed-secret", ""]);
  // Past the bound the one seen longest ago goes; a value seen again counts as seen last.
  memory.remember(["token-two"]);
  expect(memory.with(["token-three"]).sort()).toEqual(["removed-secret", "token-three", "token-two"]);
  // What is current is always in, whatever the bound.
  expect(memory.with(["a-1", "a-2", "a-3", "a-4"]).sort()).toEqual(["a-1", "a-2", "a-3", "a-4"]);
});
