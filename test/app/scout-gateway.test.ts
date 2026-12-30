import { afterAll, beforeAll, expect, test } from "bun:test";
import net from "node:net";
import { join } from "node:path";
import { agentSubjects, stillBound, type PlacedPet } from "../../src/app/agents";
import { petCredentials } from "../../src/app/gateway";
import { petKeys } from "../../src/app/keys";
import { secretBinding } from "../../src/app/scout-secret-access";
import { decide, type SubjectRule } from "../../src/core/egress";
import type { House } from "../../src/core/household";
import { secretPlaceholder, type PlacedSecret, type Secret } from "../../src/core/secrets";
import { usableHosts } from "../../src/core/scouts";
import { ensureCertificates } from "../../src/infra/certificates";
import type { GatewayPolicy } from "../../src/infra/gateway-policy";
import { startInterceptor, type Interceptor } from "../../src/infra/mitm-server";
import { startProxy } from "../../src/infra/proxy-server";
import { tempDir } from "../helpers";

/*
 * Placeholder inertness through the whole chain (scouts v2.2 amendments 3 and 4): a scout run's placed secrets (frozen
 * at Run to their usable hosts, each with its binding) → the gateway's rules (`petKeys`) → the proxy and the MITM →
 * a local HTTPS upstream that records what arrives. A placeholder is filled in only for a secret the run was approved
 * to use, on its frozen hosts, in its header, while it is still bound as approved; anything else passes as it is.
 */

let ca: string;
let upstream: ReturnType<typeof Bun.serve>;
let interceptor: Interceptor;
let proxy: net.Server;
let proxyUrl: string;
let target: { host: string; port: number };
let policy: GatewayPolicy;
let rules: SubjectRule[] = [];
const seen: Record<string, string>[] = [];
let files: Record<string, string> = {};
/** What the proxy logged of each connect (its refusals' reasons among it). */
const proxyLog: string[] = [];

const secret = (name: string, extra: Partial<Secret> = {}): Secret => ({ name, value: `real-${name}-value`, hosts: [target], header: "authorization", env: `${name.toUpperCase().replaceAll("-", "_")}_TOKEN`, ...extra });
/** A secret as a scout run is placed with it: its approved hosts (`usableHosts` of the run's network) and binding. */
const frozen = (each: Secret, network = [target]): PlacedSecret => ({ name: each.name, hosts: usableHosts(each.hosts, network).usable, header: each.header, env: each.env, placeholder: secretPlaceholder(each.name), binding: secretBinding(each) });

/**
 * The gateway as the daemon publishes it for one scout run of `work`, its secrets placed as given, the workspaces' as
 * given; its network `allow` (the upstream's host by default), and the owner's grants for the run. `publicOnly`: its
 * entries as the daemon publishes them, reaching public addresses only (the test's upstream, on this machine, then
 * refused); else let through, so what is filled in can be seen.
 */
function publish(placed: PlacedSecret[], houses: Pick<House, "name" | "secrets">[], grants: SubjectRule["grants"] = [], { allow = [target], publicOnly = false }: { allow?: { host: string; port: number }[]; publicOnly?: boolean } = {}) {
  const pet = { house: "work", pet: "scout-1", agent: { credentialHeaders: [] }, key: "none", keyUse: { wire: [] }, secrets: placed, scout: { definition: "scout", parent: "sibling", homePath: "/tmp", instructions: "", network: { kind: "allowlist", allow: allow.map((entry) => ({ ...entry, reach: "public" })) } } } as unknown as PlacedPet;
  const keys = petKeys([pet], [], new Map(), houses);
  files = keys.secrets;
  policy = { rules: [], tokens: [], keys: keys.pets } as unknown as GatewayPolicy;
  rules = agentSubjects([pet]).map((spec) => ({ ...spec, policy: publicOnly ? spec.policy : { kind: "allowlist" as const, allow: spec.policy.allow.map((entry) => ({ ...entry, reach: undefined })) }, grants: publicOnly ? grants : grants.map((grant) => ({ ...grant, entry: { ...grant.entry, reach: undefined } })) }));
}

beforeAll(async () => {
  const { files: tls } = await ensureCertificates(join(tempDir(), "tls"), ["localhost"]);
  ca = await Bun.file(tls.caCert).text();
  const keyPair = { cert: await Bun.file(tls.leafCert).text(), key: await Bun.file(tls.leafKey).text() };
  upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: keyPair, fetch(request) { seen.push(Object.fromEntries(request.headers)); return Response.json({ ok: true }); } });
  target = { host: "localhost", port: upstream.port! };
  interceptor = startInterceptor({ ...keyPair, credentials: (pet, to) => petCredentials(policy, pet, to), readSecret: (name) => files[name], log: () => {}, upstreamCa: ca });
  proxy = await startProxy({ host: "127.0.0.1", port: 0, rules: () => rules, identify: () => ({ house: "work", pet: "scout-1" }), interceptor, log: (entry) => { proxyLog.push(JSON.stringify(entry)); } });
  proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
});
afterAll(() => { proxy.close(); interceptor.stop(); upstream.stop(true); });

/** What reached the upstream of one request (none: the gateway refused it, never sending it on; the proxy too). */
const send = async (headers: Record<string, string>) => {
  seen.length = 0;
  try {
    const response = await fetch(`https://localhost:${target.port}/check`, { proxy: proxyUrl, tls: { ca }, headers, keepalive: false });
    await response.text();
  } catch (error) {
    // The proxy refused the tunnel (403): nothing was sent on.
    if ((error as { code?: string }).code !== "ERR_PROXY_TUNNEL") throw error;
  }
  return seen[0] ?? {};
};

test("an approved secret is filled in on its host; a pasted placeholder of one it was not approved for passes as it is, right beside it", async () => {
  const opted = secret("github"), unopted = secret("stripe"), bots = secret("npm"), atlas = secret("github-atlas");
  publish([frozen(opted)], [{ name: "work", secrets: [opted, unopted, bots, atlas] }, { name: "home", secrets: [secret("stripe", { value: "another-workspace" })] }]);
  expect((await send({ authorization: `Bearer ${secretPlaceholder("github")}` })).authorization).toBe("Bearer real-github-value");
  for (const name of ["stripe", "npm", "github-atlas"]) expect((await send({ authorization: `Bearer ${secretPlaceholder(name)}` })).authorization).toBe(`Bearer ${secretPlaceholder(name)}`);
  // In another header than its own: never filled in.
  expect((await send({ "x-api-key": secretPlaceholder("github") }))["x-api-key"]).toBe(secretPlaceholder("github"));
  expect(JSON.stringify(seen)).not.toContain("another-workspace");
});

test("two approved secrets on one host and header, names sharing a prefix: each placeholder selects its own", async () => {
  const github = secret("github"), atlas = secret("github-atlas");
  publish([frozen(github), frozen(atlas)], [{ name: "work", secrets: [github, atlas] }]);
  expect((await send({ authorization: `token ${secretPlaceholder("github-atlas")}` })).authorization).toBe("token real-github-atlas-value");
  expect((await send({ authorization: `token ${secretPlaceholder("github")}` })).authorization).toBe("token real-github-value");
});

test("a rotation of an approved secret is filled in with its new value; a rebinding (its header changed, or made again otherwise) never gets its value", async () => {
  const github = secret("github");
  const placed = [frozen(github)];
  publish(placed, [{ name: "work", secrets: [{ ...github, value: "rotated-github-value" }] }]);
  expect((await send({ authorization: `Bearer ${secretPlaceholder("github")}` })).authorization).toBe("Bearer rotated-github-value");
  for (const rebound of [{ ...github, header: "x-github" }, { ...github, env: "OTHER_TOKEN" }, { ...github, hosts: [target, { host: "gist.github.com", port: 443 }] }, { ...github, value: "household-source:vault:acct-1" }]) {
    // Published as it was placed (the placement drops it, below): the gateway has no rule for it, so its request is
    // refused there, never sent on with a value.
    publish(placed, [{ name: "work", secrets: [rebound] }]);
    expect(await send({ authorization: `Bearer ${secretPlaceholder("github")}` })).toEqual({});
    expect(files).toEqual({});
    expect(stillBound(placed, [rebound])).toEqual([]); // and the placement itself drops it
  }
});

test("a secret shown unavailable on the card stays unfilled after its host is granted mid-run; approved ones keep working (amendment 3)", async () => {
  const github = secret("github"), stripe = secret("stripe");
  // The run's network named another host: stripe's host was not in it, so it was frozen with no usable host.
  const elsewhere = [{ host: "api.github.example", port: 443 }];
  expect(usableHosts(stripe.hosts, elsewhere)).toEqual({ usable: [], unusable: [target] });
  const placed = [frozen(github, [target]), frozen(stripe, elsewhere)].filter((each) => each.hosts.length);
  expect(placed.map((each) => each.name)).toEqual(["github"]);
  const houses = [{ name: "work", secrets: [github, stripe] }];
  // Its network as approved: the upstream's host is not in it, so a request there is refused, never sent on.
  publish(placed, houses, [], { allow: elsewhere });
  expect(await send({ authorization: `Bearer ${secretPlaceholder("stripe")}` })).toEqual({});
  // The owner grants the host for this run: it is reached now, and stripe's placeholder still goes as it is.
  publish(placed, houses, [{ pet: "scout-1", entry: { ...target, expiresAt: Date.now() + 60_000 } }], { allow: elsewhere });
  expect((await send({ authorization: `Bearer ${secretPlaceholder("stripe")}` })).authorization).toBe(`Bearer ${secretPlaceholder("stripe")}`);
  // github was frozen to this host when approved: filled in.
  expect((await send({ authorization: `Bearer ${secretPlaceholder("github")}` })).authorization).toBe("Bearer real-github-value");
});

test("a scout's exact name that resolves to this machine is refused by the proxy after resolving it (public addresses only), with a secret for it or not", async () => {
  const github = secret("github");
  publish([frozen(github)], [{ name: "work", secrets: [github] }], [], { publicOnly: true });
  expect(rules[0]!.policy.allow.find((entry) => entry.host === "localhost")?.reach).toBe("public");
  proxyLog.length = 0;
  expect(await send({ authorization: `Bearer ${secretPlaceholder("github")}` })).toEqual({});
  // Allowed by name, refused once it resolved: to an address of this machine.
  expect(proxyLog.some((line) => line.includes(`"reason":"host localhost:${target.port} is not on the public internet`))).toBe(true);
  // A grant mid-run reaches public addresses only too.
  publish([frozen(github)], [{ name: "work", secrets: [github] }], [{ pet: "scout-1", entry: { ...target, reach: "public", expiresAt: Date.now() + 60_000 } }], { allow: [{ host: "api.github.example", port: 443 }], publicOnly: true });
  expect(await send({})).toEqual({});
});

test("a secret on its harness's provider host, in its own header, is filled in beside the provider's key (a provider-host overlap)", async () => {
  const extra = secret("provider-extra", { header: "x-extra" });
  const pet = { house: "work", pet: "scout-1", agent: { credentialHeaders: [] }, key: "claude", keyUse: { wire: [{ target, header: "authorization", prefix: "Bearer " }] }, secrets: [frozen(extra)], scout: { definition: "scout", parent: "sibling", homePath: "/tmp", instructions: "", network: { kind: "allowlist", allow: [] } } } as unknown as PlacedPet;
  const keys = petKeys([pet], [{ name: "claude", provider: "anthropic", value: "real-provider-key" }], new Map(), [{ name: "work", secrets: [extra] }]);
  files = keys.secrets;
  policy = { rules: [], tokens: [], keys: keys.pets } as unknown as GatewayPolicy;
  rules = agentSubjects([pet]).map((spec) => ({ ...spec, policy: { kind: "allowlist" as const, allow: spec.policy.allow.map((entry) => ({ ...entry, reach: undefined })) } }));
  const arrived = await send({ authorization: "Bearer placeholder", "x-extra": secretPlaceholder("provider-extra") });
  expect(arrived.authorization).toBe("Bearer real-provider-key");
  expect(arrived["x-extra"]).toBe("real-provider-extra-value");
});

test("a scout's subject reaches public addresses only (amendment 1): an exact name or a provider host on a private or own address is refused, a run entry over a provider host widens nothing", () => {
  const pet = { house: "work", pet: "scout-1", keyUse: { wire: [{ target: { host: "api.anthropic.com", port: 443 } }] }, scout: { definition: "scout", parent: "sibling", homePath: "/tmp", instructions: "", network: { kind: "allowlist", allow: [{ host: "db.example.com", port: 5432 }, { host: "api.anthropic.com", port: 443 }] } } } as unknown as PlacedPet;
  const own = agentSubjects([pet]);
  expect(own[0]!.policy.allow.every((entry) => entry.reach === "public")).toBe(true);
  for (const name of ["db.example.com:5432", "api.anthropic.com:443"]) {
    const [host, port] = name.split(":");
    const verdict = decide(own, { house: "work", pet: "scout-1" }, { host: host!, port: Number(port) });
    // Allowed by name, as far as public addresses: the proxy refuses it after resolving to anything else.
    expect(verdict).toMatchObject({ verdict: "allow", reach: "public" });
  }
  // A literal on the local network or this machine: refused before anything is resolved.
  for (const host of ["10.0.0.5", "127.0.0.1", "localhost"]) expect(decide([{ ...own[0]!, policy: { kind: "allowlist", allow: [{ host: "*", port: 443, reach: "public" }] } }], { house: "work", pet: "scout-1" }, { host, port: 443 }).verdict).toBe("deny");
});
