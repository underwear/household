import { describe, expect, test } from "bun:test";
import {
  canonicalHostName, dropBodyHeaders, formatOutboundEntry, outboundCovers, outboundTarget, parseOutboundEntry, parseOutboundOrigins, redirectedMethod, crossOriginHeaders,
  type OutboundEntry,
} from "../../src/core/outbound";

/*
 * The rules of a plugin's outbound hosts (p4-design.md §2.2 steps 1, 2 and 5): canonical names, the manifest's entries
 * (exact hosts; wildcards only off public suffixes), matching, URLs, redirects' requests, and the test servers' override.
 */

const entry = (text: string, wildcards = true): OutboundEntry => {
  const parsed = parseOutboundEntry(text, { wildcards });
  if ("refused" in parsed) throw new Error(parsed.refused);
  return parsed;
};
const refusal = (text: string, wildcards = true): string => {
  const parsed = parseOutboundEntry(text, { wildcards });
  if (!("refused" in parsed)) throw new Error(`accepted ${text}`);
  return parsed.refused;
};

describe("a host's one spelling", () => {
  test.each([
    ["api.example.org", "api.example.org"],
    ["API.Example.ORG", "api.example.org"],
    ["api.example.org.", "api.example.org"],
    ["bücher.example.org", "xn--bcher-kva.example.org"],
    ["xn--bcher-kva.example.org", "xn--bcher-kva.example.org"],
  ])("%s is %s", (text, canonical) => expect(canonicalHostName(text)).toBe(canonical));

  test.each(["", ".", "a..b", "-a.example.org", "a_b.example.org", "a b.example.org", "x".repeat(64) + ".example.org"])("%j is no host name", (text) => {
    expect(canonicalHostName(text)).toBeUndefined();
  });
});

describe("a manifest's outbound entry", () => {
  test("an exact host, with or without a port (none is 443), canonical", () => {
    expect(entry("API.Example.org.")).toEqual({ host: "api.example.org", port: 443, wildcard: false });
    expect(entry("api.example.org:8443")).toEqual({ host: "api.example.org", port: 8443, wildcard: false });
    expect(entry("bücher.example.org")).toEqual({ host: "xn--bcher-kva.example.org", port: 443, wildcard: false });
    expect(formatOutboundEntry(entry("api.example.org:443"))).toBe("api.example.org");
    expect(formatOutboundEntry(entry("*.example.org:8443"))).toBe("*.example.org:8443");
  });

  test.each([
    ["127.0.0.1", "is an address"],
    ["10.0.0.1:443", "is an address"],
    ["[::1]", "is an address"],
    ["::1", "is an address"],
    ["fe80::1", "is an address"],
    ["localhost", "stays on this computer"],
    ["LOCALHOST.", "stays on this computer"],
    ["api.localhost", "stays on this computer"],
    ["printer.local", "stays on this computer"],
    ["metadata.google.internal", "stays on this computer"],
    ["intranet", "stays on this computer"],
    ["https://api.example.org", "must be a host"],
    ["api.example.org/path", "must be a host"],
    ["user@api.example.org", "must be a host"],
    ["api.example.org:0", "is not 1 to 65535"],
    ["api.example.org:65536", "is not 1 to 65535"],
    ["api.example.org:08443", "is not 1 to 65535"],
    ["api.example.org:", "is not 1 to 65535"],
    ["a..example.org", "is not a host name"],
    ["api.*.example.org", "only as its first label"],
    ["**.example.org", "only as its first label"],
    ["*", "only as its first label"],
    ["*.corp.internal", "stays on this computer"],
  ])("%s is refused (%s)", (text, words) => expect(refusal(text)).toContain(words));

  // The wildcard table (M1.4): a wildcard is a local plugin's only, over a suffix anyone cannot register under.
  test.each([
    ["*.example.org", true],
    ["*.api.example.org", true],
    ["*.amazonaws.com", true], // amazonaws.com itself is no public suffix; its public sub-suffixes are never matched (below)
    ["*.com", false],
    ["*.co.uk", false],
    ["*.github.io", false],
    ["*.ngrok.io", false],
    ["*.s3.amazonaws.com", false],
    ["*.blob.core.windows.net", false],
    ["*.herokuapp.com", false],
    ["*.appspot.com", false],
  ])("wildcard %s accepted: %p", (text, accepted) => {
    const parsed = parseOutboundEntry(text, { wildcards: true });
    if (accepted) expect(parsed).toEqual({ host: text.slice(2), port: 443, wildcard: true });
    else expect("refused" in parsed && parsed.refused).toContain("a public suffix");
  });

  test("a wildcard over a top-level domain, or from a bundled plugin, is refused", () => {
    expect(refusal("*.org")).toContain("a top-level domain");
    expect(refusal("*.example.org", false)).toContain("names each host exactly");
  });
});

describe("matching a host against the entries", () => {
  const entries = [entry("api.example.org"), entry("files.example.org:8443"), entry("*.example.net"), entry("*.amazonaws.com")];

  test.each([
    ["api.example.org", 443, true],
    ["api.example.org", 8443, false],
    ["files.example.org", 8443, true],
    ["files.example.org", 443, false],
    ["other.example.org", 443, false],
    ["example.org", 443, false],
    ["a.example.net", 443, true],
    ["a.b.example.net", 443, true],
    ["example.net", 443, false], // a wildcard never matches its suffix itself
    ["aexample.net", 443, false],
    ["a.example.net", 8443, false],
    ["ec2.amazonaws.com", 443, true],
    ["bucket.s3.amazonaws.com", 443, false], // under the public suffix s3.amazonaws.com: anyone's
    ["x.bucket.s3.amazonaws.com", 443, false],
    ["127.0.0.1", 443, false],
    ["::1", 443, false],
  ])("%s:%d covered: %p", (host, port, covered) => expect(outboundCovers(entries, host, port)).toBe(covered));
});

describe("a URL a plugin asks for", () => {
  const ok = (input: string, base?: string) => {
    const target = outboundTarget(input, "https:", base ? new URL(base) : undefined);
    if ("refused" in target) throw new Error(target.refused);
    return target;
  };
  const refused = (input: string, scheme: "https:" | "wss:" = "https:") => {
    const target = outboundTarget(input, scheme);
    if (!("refused" in target)) throw new Error(`accepted ${input}`);
    return target.refused;
  };

  test("is canonical: lower case, no trailing dot, punycode, 443 unless it says another port", () => {
    expect(ok("https://API.Example.org./bot123:abc/getMe?x=1#frag")).toMatchObject({ host: "api.example.org", port: 443, authority: "api.example.org", path: "/bot123:abc/getMe?x=1", origin: "https://api.example.org" });
    expect(ok("https://api.example.org:443/").authority).toBe("api.example.org");
    expect(ok("https://api.example.org:8443/").authority).toBe("api.example.org:8443");
    // An IDN homograph of a declared host is another host: its punycode.
    expect(ok("https://аpi.example.org/").host).toBe("xn--pi-6kc.example.org");
    // A numeric address in any spelling is the address it means.
    expect(ok("https://2130706433/").host).toBe("127.0.0.1");
    expect(ok("https://0x7f.1/").host).toBe("127.0.0.1");
    expect(ok("https://[::ffff:127.0.0.1]/").host).toBe("::ffff:7f00:1");
  });

  test("a redirect's Location is read against the URL it answers", () => {
    expect(ok("/next?y=2", "https://api.example.org/first").path).toBe("/next?y=2");
    expect(ok("//other.example.org/x", "https://api.example.org/first").host).toBe("other.example.org");
  });

  test("is refused for another scheme, a user or a password, or no URL; the words never quote the path", () => {
    expect(refused("http://api.example.org/botSECRET/getMe")).toBe("api.example.org is reached over https only");
    expect(refused("https://user:pw@api.example.org/botSECRET")).toBe("a URL of api.example.org may not carry a user or a password");
    expect(refused("https://api.example.org/", "wss:")).toBe("api.example.org is reached over wss only");
    expect(refused("not a url /botSECRET")).toBe("it is not a URL");
    for (const words of [refused("http://api.example.org/botSECRET/getMe"), refused("https://user:pw@api.example.org/botSECRET")]) expect(words).not.toContain("SECRET");
  });
});

describe("a redirect's next request", () => {
  test.each([
    [301, "POST", "GET", false],
    [302, "POST", "GET", false],
    [303, "POST", "GET", false],
    [303, "PUT", "GET", false],
    [303, "HEAD", "HEAD", true],
    [301, "PUT", "PUT", true],
    [302, "GET", "GET", true],
    [307, "POST", "POST", true],
    [308, "PUT", "PUT", true],
  ])("%d after %s: %s, body kept %p", (status, method, next, keepBody) => {
    expect(redirectedMethod(status, method)).toEqual({ method: next, keepBody });
  });

  test("a hop to another origin keeps the safelisted headers and those the plugin names, never a credential; a body's headers go with the body", () => {
    const headers = new Headers({ authorization: "Bearer t", cookie: "c=1", "proxy-authorization": "p", "x-api-key": "k", "x-goog-api-key": "g", "user-agent": "ua", "x-trace": "1", accept: "application/json", "content-type": "text/plain" });
    // Naming a credential to keep keeps nothing: credentials never cross.
    crossOriginHeaders(headers, { credentialHeaders: ["X-Api-Key"], keepHeaders: ["X-Trace", "authorization", "x-api-key"] });
    expect([...headers.keys()].sort()).toEqual(["accept", "content-type", "x-trace"]);
    dropBodyHeaders(headers);
    expect([...headers.keys()]).toEqual(["accept", "x-trace"]);
  });
});

describe("HOUSEHOLD_OUTBOUND_ORIGINS", () => {
  test("maps named hosts to local servers; what is not one is said and left out", () => {
    const { origins, problems } = parseOutboundOrigins("api.example.org=http://127.0.0.1:9911, files.example.org:8443=https://localhost:9912/ ,bad, *.example.org=http://127.0.0.1:1, x.example.org=http://10.0.0.5:80, y.example.org=http://127.0.0.1:2/path");
    expect([...origins]).toEqual([
      ["api.example.org:443", { scheme: "http", address: "127.0.0.1", port: 9911 }],
      ["files.example.org:8443", { scheme: "https", address: "127.0.0.1", port: 9912 }],
    ]);
    expect(problems).toHaveLength(4);
    expect(parseOutboundOrigins(undefined)).toEqual({ origins: new Map(), problems: [] });
  });

  test("a local name (.test, .local, localhost) is said to be one, which can never be an outbound host; left out", () => {
    const { origins, problems } = parseOutboundOrigins("api.test=http://127.0.0.1:9911,Printer.Local:8443=http://127.0.0.1:1,nas=http://127.0.0.1:2");
    expect(origins.size).toBe(0);
    expect(problems).toEqual(["api.test", "printer.local", "nas"].map((host) => `HOUSEHOLD_OUTBOUND_ORIGINS: "${host}" is a local name (.test, .local, localhost, a one-label name and the like), and a local name can never be an outbound host: map a public name instead (api.example.org=http://127.0.0.1:port); left out`));
  });
});
