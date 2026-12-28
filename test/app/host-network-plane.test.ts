import { expect, spyOn, test } from "bun:test";
import { Revocations, type CallerGate } from "../../src/app/revocations";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import net from "node:net";
import { HostNetworkPlane, type Meter } from "../../src/app/host-network-plane";
import type { ProxyLogEntry } from "../../src/infra/proxy-server";
import { AGENT_API_SECRET } from "../../src/app/gateway";
import type { PetKeys, SubjectSpec } from "../../src/app/gateway";
import { ensureCertificates } from "../../src/infra/certificates";
import { PetTokenRegistry } from "../../src/infra/pet-token-registry";
import { SIGNIN_ENDED, SIGNIN_SOURCE_OFF, SOURCE_NOT_FOR_HOST, TOKEN_UNAVAILABLE } from "../../src/infra/mitm-server";
import { keeperSource } from "../../src/app/credential-sources";
import type { AgentAdapter } from "../../src/core/agent";
import type { KeeperOptions, SigninVm } from "../../src/core/credential-source";
import { claudeSignin, SigninState, SigninStore, startClaudeRefresh } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { credentialsFile } from "../../src/agent-adapters/claude-code-tmux/signin";
import type { KeySource } from "../../src/app/source-values";
import { petKeys } from "../../src/app/keys";
import type { PlacedPet } from "../../src/app/agents";
import { SourceValues, type SourceProvider } from "../../src/app/source-values";
import type { SourceOut, SourceRef } from "../../src/core/plugin";
import type { House } from "../../src/core/household";
import type { Endpoint } from "../../src/core/network-policy";
import { listenerCount, tempDir, waitFor } from "../helpers";

/** `resolve`: the DNS a host that may reach public addresses only is looked up in (default: the system's). */
async function setup(resolve?: (host: string) => Promise<string[]>, meter?: Meter, gate?: CallerGate) {
  const root = tempDir();
  const { files } = await ensureCertificates(join(root, "upstream"), ["localhost"]);
  const seen: { headers: Record<string, string>; path: string }[] = [];
  const secondChunk = Promise.withResolvers<void>();
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    tls: { cert: readFileSync(files.leafCert, "utf8"), key: readFileSync(files.leafKey, "utf8") },
    fetch(request) {
      seen.push({ headers: Object.fromEntries(request.headers), path: new URL(request.url).pathname });
      if (new URL(request.url).pathname !== "/stream") return Response.json({ ok: true });
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("one\n"));
          await secondChunk.promise;
          controller.enqueue(new TextEncoder().encode("two\n"));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => Response.json({ headers: Object.fromEntries(request.headers), path: new URL(request.url).pathname }) });
  const tokens = new PetTokenRegistry(join(root, "pet-tokens.json"));
  const sibling = tokens.tokenFor({ house: "work", pet: "sibling" });
  const chair = tokens.tokenFor({ house: "work", pet: "chair" });
  const target = { host: "localhost", port: upstream.port! };
  const spec: SubjectSpec = { subject: { kind: "house", name: "work" }, policy: { kind: "allowlist", allow: [target] }, intercept: [target] };
  const credentials = (secret: string) => [{ target, header: "authorization", prefix: "Bearer ", strip: ["authorization", "x-api-key"], secret }];
  const keys: PetKeys = {
    pets: [{ house: "work", pet: "sibling", credentials: credentials("key.one") }, { house: "work", pet: "chair", credentials: credentials("key.two") }],
    secrets: { "key.one": "first-secret", "key.two": "second-secret" },
  };
  const options = { gatewaySecretsDir: join(root, "secrets"), tlsDir: join(root, "tls"), tokens, guestHost: "127.0.0.1", proxyPort: 0, relayPort: 0,
    upstreamCa: readFileSync(files.caCert, "utf8"), timeouts: { lingerMs: 5, headMs: 1000, connectMs: 1000 }, resolve, ...(gate ? { gate } : {}) };
  const plane = new HostNetworkPlane(options);
  /** What the gateway told of its connections and requests, as the daemon's event log hears it. */
  const logged: ProxyLogEntry[] = [];
  const log = () => JSON.stringify(logged);
  await plane.reset((entry) => logged.push(entry), meter);
  const access = { url: api.url.origin, secret: "daemon-secret" };
  const reconcile = (specs = [spec], value = keys) => plane.reconcile(specs, value, access);
  await reconcile();
  const ca = readFileSync(join(options.tlsDir, "ca.crt"), "utf8");
  const proxy = (token?: string) => token ? plane.proxyUrl.replace("http://", `http://household:${token}@`) : plane.proxyUrl;
  const call = (token = sibling, path = "/", headers: Record<string, string> = {}) => fetch(`https://localhost:${upstream.port}${path}`, {
    proxy: proxy(token), headers: { authorization: "Bearer placeholder", ...headers }, tls: { ca }, keepalive: false,
  });
  const stop = async () => { secondChunk.resolve(); await plane.stop(); await api.stop(true); await upstream.stop(true); };
  return { plane, options, tokens, sibling, chair, target, spec, keys, access, reconcile, ca, seen, call, proxy, stop, secondChunk, api, log };
}

test("host network plane authenticates CONNECT and relay by pet tokens, swaps each pet's key and strips House capabilities", async () => {
  const env = await setup();
  try {
    expect(env.plane.proxyUrl).toStartWith("http://127.0.0.1:");
    const status = await env.reconcile();
    expect(status.subjects).toEqual([env.spec]);
    expect(status.subjects[0]).not.toHaveProperty("cidr");
    expect(status.subjects[0]).not.toHaveProperty("network");
    await expect(fetch(`https://localhost:${env.target.port}`, { proxy: env.proxy(), tls: { ca: env.ca } })).rejects.toThrow();
    await expect(env.call("A".repeat(43))).rejects.toThrow();
    expect((await env.call()).status).toBe(200);
    expect((await env.call(env.chair, "/other", { "x-household-token": env.chair, "proxy-authorization": "must-not-leak" })).status).toBe(200);
    expect(env.seen.map(({ headers }) => headers.authorization)).toEqual(["Bearer first-secret", "Bearer second-secret"]);
    expect(env.seen[1]!.headers).not.toHaveProperty("x-household-token");
    expect(env.seen[1]!.headers).not.toHaveProperty("proxy-authorization");
    const spoofed = { "x-household-token": env.sibling, "x-household-house": "other", "x-household-pet": "chair", "x-household-secret": "spoofed" };
    const relayed = await fetch(`${env.plane.relayUrl}/mcp`, { method: "POST", body: "{}", headers: spoofed });
    const echoed = await relayed.json() as { headers: Record<string, string>; path: string };
    expect(echoed.path).toBe("/mcp");
    expect(echoed.headers).toMatchObject({ "x-household-house": "work", "x-household-pet": "sibling", "x-household-secret": "daemon-secret" });
    expect(echoed.headers).not.toHaveProperty("x-household-token");
    expect((await fetch(`${env.plane.relayUrl}/events`, { method: "POST", body: "{}" })).status).toBe(403);
    expect((await fetch(`${env.plane.relayUrl}/events`, { method: "POST", body: "{}", headers: { "x-household-token": "invalid" } })).status).toBe(403);
    expect(statSync(join(env.options.gatewaySecretsDir, AGENT_API_SECRET)).mode & 0o777).toBe(0o600);
    // Connections and intercepted requests alike reach the log, never a capability or key.
    await waitFor(() => env.log().includes('"kind":"request"'));
    expect(env.log()).toContain('"verdict":"ALLOW"');
    for (const secret of [env.sibling, env.chair, "first-secret", "second-secret", "daemon-secret"]) expect(env.log()).not.toContain(secret);
  } finally { await env.stop(); }
});

test("host reconciliation updates policies and keys immediately, reads refreshed key files and revokes removed pets without IP fallback", async () => {
  const env = await setup();
  try {
    writeFileSync(join(env.options.gatewaySecretsDir, "key.one"), "refreshed-secret", { mode: 0o600 });
    await env.call();
    expect(env.seen.at(-1)!.headers.authorization).toBe("Bearer refreshed-secret");
    const changed: PetKeys = { pets: [env.keys.pets[0]!], secrets: { "key.one": "replacement-secret" } };
    await env.reconcile([env.spec], changed);
    await env.call();
    expect(env.seen.at(-1)!.headers.authorization).toBe("Bearer replacement-secret");
    expect(existsSync(join(env.options.gatewaySecretsDir, "key.two"))).toBe(false);
    expect((await fetch(`${env.plane.relayUrl}/events`, { method: "POST", body: "{}", headers: { "x-household-token": env.chair } })).status).toBe(403);
    await expect(env.call(env.chair)).rejects.toThrow();
    // Expiry remains attached to the live in-memory allowlist, independently of a later reconciliation.
    await env.reconcile([{ ...env.spec, policy: { kind: "allowlist", allow: [{ ...env.target, expiresAt: Date.now() - 1 }] } }], changed);
    await expect(env.call()).rejects.toThrow();
    expect(env.seen).toHaveLength(2);
  } finally { await env.stop(); }
});

test("revoking fails closed: the live table drops the bot's token and key first, even when its registry cannot be written", async () => {
  const env = await setup();
  try {
    expect((await env.call(env.chair)).status).toBe(200);
    spyOn(env.tokens, "revoke").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => env.plane.revoke([{ house: "work", pet: "chair" }])).toThrow("disk full");
    expect([env.plane.policy.tokens!.map(({ pet }) => pet), env.plane.policy.keys!.map(({ pet }) => pet)]).toEqual([["sibling"], ["sibling"]]);
    await expect(env.call(env.chair)).rejects.toThrow();
    expect((await fetch(`${env.plane.relayUrl}/events`, { method: "POST", body: "{}", headers: { "x-household-token": env.chair } })).status).toBe(403);
    expect((await env.call()).status).toBe(200);
  } finally { await env.stop(); }
});

test("host TLS host changes drain active model streams and reuse the CA; stop closes all listeners", async () => {
  const env = await setup();
  try {
    const streamed = await env.call(env.sibling, "/stream");
    const reader = streamed.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("one\n");
    const extra = { host: "api.example.org", port: 443 };
    await env.reconcile([{ ...env.spec, intercept: [...env.spec.intercept, extra] }]);
    expect(readFileSync(join(env.options.tlsDir, "ca.crt"), "utf8")).toBe(env.ca);
    env.secondChunk.resolve();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("two\n");
    expect((await reader.read()).done).toBe(true);
    const proxyPort = env.plane.proxyPort;
    const relayPort = env.plane.relayPort;
    await env.plane.stop();
    await expect(fetch(`http://127.0.0.1:${relayPort}/events`)).rejects.toThrow();
    await expect(fetch(`http://127.0.0.1:${proxyPort}`)).rejects.toThrow();
  } finally { await env.stop(); }
});

test("host wildcard policies keep the existing private-address guard", async () => {
  const env = await setup();
  try {
    await env.reconcile([{ ...env.spec, policy: { kind: "allowlist", allow: [{ host: "*", port: "*" }] }, intercept: [] }]);
    // localhost resolves to loopback: wildcard policy cannot reach the host even with a valid capability.
    await expect(env.call()).rejects.toThrow();
    expect(env.seen).toEqual([]);
    await waitFor(() => env.log().includes("DENY"));
  } finally { await env.stop(); }
});

test("published host policies are snapshots; a failed credential publication closes credential access", async () => {
  const env = await setup();
  try {
    const published = await env.reconcile();
    published.subjects[0]!.policy.allow.length = 0;
    env.keys.pets[0]!.credentials.length = 0;
    expect((await env.call()).status).toBe(200);
    const before = env.seen.length;
    env.tokens.stage = () => { throw new Error("registry write failed"); };
    await expect(env.reconcile()).rejects.toThrow("registry write failed");
    expect((await env.call()).status).toBe(403);
    expect(env.seen).toHaveLength(before);
  } finally { await env.stop(); }
});

test("a publication that fails once the registry is prepared leaves the registry's tokens as the published policy has them", async () => {
  const env = await setup();
  try {
    const before = env.plane.policy.tokens;
    const sibling = { house: "work", pet: "sibling" }, chair = { house: "work", pet: "chair" };
    // The next publication would drop chair and issue sibling's token anew for a placement; a secret file of it cannot
    // be written (its temporary name is a folder), after the registry has prepared all that.
    const blocked = join(env.options.gatewaySecretsDir, ".key.one.tmp");
    mkdirSync(blocked);
    const next = { pets: [{ ...env.keys.pets[0]!, placement: "bot" }], secrets: { "key.one": "first-secret" } };
    await expect(env.reconcile([env.spec], next)).rejects.toThrow();
    expect([env.tokens.tokenFor(sibling), env.tokens.tokenFor(chair)]).toEqual([env.sibling, env.chair]);
    expect(env.plane.policy.tokens).toEqual(before);
    expect(env.plane.policy.tokens.map((entry) => entry.placement)).toEqual([undefined, undefined]);
    // Written once the folder is gone: now both happen.
    rmSync(blocked, { recursive: true });
    const published = await env.reconcile([env.spec], next);
    expect(published.tokens).toEqual([{ ...sibling, placement: "bot", sha256: expect.any(String) }]);
    expect(env.tokens.tokenFor(sibling)).not.toBe(env.sibling);
    expect(env.tokens.tokenFor(chair)).not.toBe(env.chair);
  } finally { await env.stop(); }
});

test("a publication that fails once swapped in (an open tunnel cannot be judged again, the registry cannot be written) rolls back, the registry untouched", async () => {
  const env = await setup();
  try {
    const sibling = { house: "work", pet: "sibling" }, chair = { house: "work", pet: "chair" };
    const stream = (await env.call(env.sibling, "/stream")).body!.getReader();
    await stream.read(); // sibling's tunnel is open: the next publication judges it again
    const before = env.plane.policy.tokens;
    const next = { pets: [env.keys.pets[0]!], secrets: { "key.one": "first-secret" } }; // chair would lose its token
    const plane = env.plane as unknown as { enforce?: () => void };
    plane.enforce = () => { throw new Error("tunnel check failed"); };
    await expect(env.reconcile([env.spec], next)).rejects.toThrow("tunnel check failed");
    delete plane.enforce;
    expect(env.plane.policy.tokens).toEqual(before);
    expect([env.tokens.tokenFor(sibling), env.tokens.tokenFor(chair)]).toEqual([env.sibling, env.chair]);
    const stage = env.tokens.stage.bind(env.tokens);
    env.tokens.stage = (wanted) => ({ ...stage(wanted), commit: () => { throw new Error("registry write failed"); } });
    await expect(env.reconcile([env.spec], next)).rejects.toThrow("registry write failed");
    env.tokens.stage = stage;
    expect(env.plane.policy.tokens).toEqual(before);
    expect(env.tokens.tokenFor(chair)).toBe(env.chair);
    // Nothing failing: chair's token goes, in the registry and the policy together.
    await env.reconcile([env.spec], next);
    expect(env.plane.policy.tokens.map((entry) => entry.pet)).toEqual(["sibling"]);
    expect(env.tokens.tokenFor(chair)).not.toBe(env.chair);
  } finally { await env.stop(); }
});

test("revoking a capability closes its old tunnel permanently while another pet's model stream continues", async () => {
  const env = await setup();
  try {
    const sibling = (await env.call(env.sibling, "/stream")).body!.getReader();
    const chair = (await env.call(env.chair, "/stream")).body!.getReader();
    await sibling.read();
    await chair.read();
    await env.reconcile([env.spec], { pets: [env.keys.pets[0]!], secrets: { "key.one": "first-secret" } });
    await expect(chair.read()).rejects.toThrow();
    env.secondChunk.resolve();
    expect(new TextDecoder().decode((await sibling.read()).value)).toBe("two\n");
    expect((await sibling.read()).done).toBe(true);
    await env.reconcile();
    const replacement = env.tokens.tokenFor({ house: "work", pet: "chair" });
    expect(replacement).not.toBe(env.chair);
    await expect(env.call(env.chair)).rejects.toThrow();
    expect((await env.call(replacement)).status).toBe(200);
  } finally { await env.stop(); }
});

test("a TLS-host publication failure retries with the desired certificate, even when the files already changed", async () => {
  const env = await setup();
  try {
    const extra = { host: "api.example.org", port: 443 };
    const desired = [{ ...env.spec, policy: { kind: "allowlist" as const, allow: [...env.spec.policy.allow, extra] }, intercept: [...env.spec.intercept, extra] }];
    const stage = env.tokens.stage.bind(env.tokens);
    env.tokens.stage = () => { throw new Error("publication failed"); };
    await expect(env.reconcile(desired)).rejects.toThrow("publication failed");
    env.tokens.stage = stage;
    await env.reconcile(desired);
    // A valid TLS handshake reaches the interceptor's no-key guard. No request goes to the real domain.
    const response = await fetch("https://api.example.org/", { proxy: env.proxy(env.sibling), tls: { ca: env.ca }, keepalive: false });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("has no key");
    expect(env.seen).toEqual([]);
  } finally { await env.stop(); }
});

test("temporary access closes an already streaming tunnel at its own deadline without reconciling", async () => {
  const env = await setup();
  try {
    const expiresAt = Date.now() + 300;
    await env.reconcile([{ ...env.spec, policy: { kind: "allowlist", allow: [{ ...env.target, expiresAt }] } }]);
    const reader = (await env.call(env.sibling, "/stream")).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("one\n");
    await expect(reader.read()).rejects.toThrow();
    expect(Date.now()).toBeGreaterThanOrEqual(expiresAt);
    await expect(env.call()).rejects.toThrow();
  } finally { await env.stop(); }
});

test("a permanent allowance keeps the provider stream alive after an overlapping temporary grant expires", async () => {
  const env = await setup();
  try {
    await env.reconcile([{ ...env.spec, policy: { kind: "allowlist", allow: [{ ...env.target, expiresAt: Date.now() + 50 }, env.target] } }]);
    const reader = (await env.call(env.sibling, "/stream")).body!.getReader();
    await reader.read();
    await Bun.sleep(80);
    env.secondChunk.resolve();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("two\n");
    expect((await reader.read()).done).toBe(true);
  } finally { await env.stop(); }
});


/** Keep arbitrary application bytes flowing over an authenticated, non-TLS CONNECT tunnel. */
async function rawTunnel(proxyPort: number, token: string, port: number) {
  const socket = net.connect({ host: "127.0.0.1", port: proxyPort });
  let received = "";
  let closed = false;
  socket.on("data", (chunk) => { received += chunk.toString(); });
  socket.on("error", () => {});
  socket.on("close", () => { closed = true; });
  socket.write(`CONNECT localhost:${port} HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`household:${token}`).toString("base64")}\r\n\r\n`);
  await waitFor(() => received.includes("\r\n\r\n") || closed);
  expect(received).toStartWith("HTTP/1.1 200 Connection Established");
  return {
    socket,
    get closed() { return closed; },
    async echo(value: string) {
      const before = received.length;
      socket.write(value);
      await waitFor(() => received.length >= before + value.length || closed);
      expect(closed).toBe(false);
      expect(received.slice(before)).toBe(value);
    },
  };
}

for (const mode of ["expiry", "revoke", "expiry with wildcard", "revoke with wildcard"] as const) {
  test(`raw TCP ${mode} closes the selected port while another port remains connected`, async () => {
    const env = await setup();
    const servers = [net.createServer((socket) => socket.pipe(socket)), net.createServer((socket) => socket.pipe(socket))];
    const tunnels: Awaited<ReturnType<typeof rawTunnel>>[] = [];
    try {
      for (const server of servers) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const ports = servers.map((server) => (server.address() as net.AddressInfo).port);
      expect(ports.every((port) => port !== 443)).toBe(true);
      const expiring = { host: "localhost", port: ports[0]!, expiresAt: Date.now() + 500 };
      const permanent = { host: "localhost", port: ports[1]! };
      const wildcard = mode.includes("wildcard") ? [{ host: "*", port: "*" as const }] : [];
      const subject = { ...env.spec, intercept: [] };
      await env.reconcile([{ ...subject, policy: { kind: "allowlist", allow: [expiring, permanent, ...wildcard] } }]);
      for (const port of ports) tunnels.push(await rawTunnel(env.plane.proxyPort, env.sibling, port));
      await tunnels[0]!.echo("raw application bytes");
      await tunnels[1]!.echo("other port before");
      if (mode.startsWith("revoke")) await env.reconcile([{ ...subject, policy: { kind: "allowlist", allow: [permanent, ...wildcard] } }]);
      await waitFor(() => tunnels[0]!.closed);
      if (mode.startsWith("expiry")) expect(Date.now()).toBeGreaterThanOrEqual(expiring.expiresAt);
      await tunnels[1]!.echo("other port after");
    } finally {
      for (const tunnel of tunnels) tunnel.socket.destroy();
      await env.stop();
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    }
  });
}

/** The proxy's answer to a CONNECT with `token`, up to its head (and a refusal's body). */
async function connectAnswer(proxyPort: number, token: string, target: string): Promise<string> {
  const socket = net.connect({ host: "127.0.0.1", port: proxyPort });
  let received = "";
  let closed = false;
  socket.on("data", (chunk) => { received += chunk.toString(); });
  socket.on("error", () => {});
  socket.on("close", () => { closed = true; });
  socket.write(`CONNECT ${target} HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`household:${token}`).toString("base64")}\r\n\r\n`);
  await waitFor(() => received.startsWith("HTTP/1.1 200") ? received.includes("\r\n\r\n") : closed);
  socket.destroy();
  return received;
}

test("a bot revoked live is refused at once, its policy still published: no CONNECT, no key, no relay; its open tunnels close, a housemate's stay", async () => {
  const revocations = new Revocations();
  const env = await setup(undefined, undefined, revocations);
  const server = net.createServer((socket) => socket.pipe(socket));
  const tunnels: Awaited<ReturnType<typeof rawTunnel>>[] = [];
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    await env.reconcile([{ ...env.spec, intercept: [env.target], policy: { kind: "allowlist", allow: [env.target, { host: "localhost", port }] } }]);
    for (const token of [env.sibling, env.chair]) tunnels.push(await rawTunnel(env.plane.proxyPort, token, port));
    expect((await env.call(env.chair)).status).toBe(200);
    revocations.revoke([{ house: "work", pet: "chair" }]);
    env.plane.cut();
    await waitFor(() => tunnels[1]!.closed);
    await tunnels[0]!.echo("still here");
    expect(env.plane.policy.tokens!.map(({ pet }) => pet)).toContain("chair");
    expect(await connectAnswer(env.plane.proxyPort, env.chair, `localhost:${port}`)).not.toStartWith("HTTP/1.1 200");
    await expect(env.call(env.chair)).rejects.toThrow();
    expect((await fetch(`${env.plane.relayUrl}/events`, { method: "POST", body: "{}", headers: { "x-household-token": env.chair } })).status).toBe(403);
    expect((await env.call()).status).toBe(200);
    // Admitted again: as it was.
    revocations.lift([{ house: "work", pet: "chair" }]);
    expect((await env.call(env.chair)).status).toBe(200);
  } finally {
    for (const tunnel of tunnels) tunnel.socket.destroy();
    await env.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a CONNECT authenticated before its bot is revoked and placed again, or before its token is issued anew, is refused when it registers", async () => {
  for (const meanwhile of ["revoked and placed again", "issued a new token"] as const) {
    const revocations = new Revocations();
    let resolving = false;
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    // Its name's lookup is held while the bot loses its access and gets it back (or its token changes).
    const env = await setup(async () => { resolving = true; await answered; return ["93.184.216.34"]; }, undefined, revocations);
    try {
      const subject = { ...env.spec, policy: { kind: "allowlist" as const, allow: [] }, intercept: [] };
      const grant = [{ pet: "chair", entry: { host: "example.net", port: 9, reach: "public" as const } }];
      await env.reconcile([{ ...subject, grants: grant }]);
      const pending = connectAnswer(env.plane.proxyPort, env.chair, "example.net:9");
      await waitFor(() => resolving);
      if (meanwhile === "revoked and placed again") {
        revocations.revoke([{ house: "work", pet: "chair" }]);
        revocations.lift([{ house: "work", pet: "chair" }]);
      } else {
        await env.reconcile([{ ...subject, grants: grant }], { ...env.keys, pets: env.keys.pets.map((pet) => pet.pet === "chair" ? { ...pet, fresh: true as const } : pet) });
      }
      answer();
      expect(await pending).not.toStartWith("HTTP/1.1 200");
      await waitFor(() => env.log().includes("the caller's capability was revoked"));
    } finally { answer(); await env.stop(); }
  }
});

test("a relay call identified before its bot is revoked and placed again is not forwarded once its body has come", async () => {
  const revocations = new Revocations();
  const env = await setup(undefined, undefined, revocations);
  try {
    let push!: (chunk: Uint8Array) => void, end!: () => void;
    const body = new ReadableStream<Uint8Array>({ start(controller) { push = (chunk) => controller.enqueue(chunk); end = () => controller.close(); } });
    const answered = fetch(`${env.plane.relayUrl}/mcp`, { method: "POST", body, headers: { "x-household-token": env.chair }, duplex: "half" } as RequestInit);
    push(new TextEncoder().encode("{"));
    await Bun.sleep(50);
    revocations.revoke([{ house: "work", pet: "chair" }]);
    revocations.lift([{ house: "work", pet: "chair" }]);
    end();
    expect((await answered).status).toBe(502);
    // Asked anew, it is admitted again.
    expect((await fetch(`${env.plane.relayUrl}/mcp`, { method: "POST", body: "{}", headers: { "x-household-token": env.chair } })).status).toBe(200);
  } finally { await env.stop(); }
});

test("relay calls that are over, their answers forwarded, leave nothing on their bot's admission signal", async () => {
  const revocations = new Revocations();
  const env = await setup(undefined, undefined, revocations);
  try {
    const held = listenerCount(revocations.admit({ house: "work", pet: "chair" }).signal);
    for (let i = 0; i < 50; i++) {
      const answer = await fetch(`${env.plane.relayUrl}/mcp`, { method: "POST", body: "{}", headers: { "x-household-token": env.chair } });
      expect(answer.status).toBe(200);
      await answer.text();
    }
    await waitFor(() => held() === 0);
  } finally { await env.stop(); }
});

test("a grant is its pet's own: a housemate is refused it, and revoking it closes only its holder's tunnel", async () => {
  const env = await setup();
  const server = net.createServer((socket) => socket.pipe(socket));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const subject = { ...env.spec, policy: { kind: "allowlist" as const, allow: [] }, intercept: [] };
    // An exact entry with no reach of its own: the per-pet mechanism alone (core tests cover how far a grant reaches).
    await env.reconcile([{ ...subject, grants: [{ pet: "sibling", entry: { host: "localhost", port } }] }]);
    const tunnel = await rawTunnel(env.plane.proxyPort, env.sibling, port);
    await tunnel.echo("sibling's grant");
    expect(await connectAnswer(env.plane.proxyPort, env.chair, `localhost:${port}`)).toEndWith("\r\n\r\nHousehold: not allowed by the network policy\n");
    await env.reconcile([{ ...subject, grants: [{ pet: "chair", entry: { host: "localhost", port } }] }]);
    await waitFor(() => tunnel.closed);
  } finally {
    await env.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("SSRF: a chat grant for a name that resolves to loopback is refused; the owner's exact entry still reaches it", async () => {
  // localtest.me: a public name whose DNS answers 127.0.0.1, what a pet would ask for to reach the host's services.
  const env = await setup(async (host) => (host === "localtest.me" ? ["127.0.0.1"] : []));
  const server = net.createServer((socket) => socket.pipe(socket));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const subject = { ...env.spec, policy: { kind: "allowlist" as const, allow: [] }, intercept: [] };
    for (const reach of ["public" as const, { pinned: ["127.0.0.1"] }]) {
      await env.reconcile([{ ...subject, grants: [{ pet: "sibling", entry: { host: "localtest.me", port, reach } }] }]);
      const answer = await connectAnswer(env.plane.proxyPort, env.sibling, `localtest.me:${port}`);
      expect(answer).toStartWith("HTTP/1.1 403 Forbidden");
      expect(answer).not.toContain("127.0.0.1");
    }
    await waitFor(() => env.log().includes("resolves to 127.0.0.1"));
    await env.reconcile([{ ...subject, policy: { kind: "allowlist", allow: [{ host: "localhost", port }] } }]);
    await (await rawTunnel(env.plane.proxyPort, env.sibling, port)).echo("the owner's own host");
  } finally {
    await env.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("the allowance meter given at reset is asked before every keyed request and told every answer, through whatever interceptor is live", async () => {
  let hold: ReturnType<NonNullable<Meter["guard"]>>;
  const observed: string[] = [];
  const env = await setup(undefined, {
    guard: (pet) => (pet.pet === "chair" ? hold : undefined),
    observe: (pet, target, headers) => observed.push(`${pet.pet} ${target.host}:${target.port} ${headers.get("content-type")}`),
  });
  try {
    expect((await env.call()).status).toBe(200);
    expect(observed).toEqual([`sibling localhost:${env.target.port} application/json;charset=utf-8`]);
    hold = { reason: "key 'two': its 7d subscription allowance is used up until Mon 16:00; overage is off for it", retryAfterMs: 120_000 };
    const held = await env.call(env.chair);
    expect(held.status).toBe(429);
    expect(held.headers.get("retry-after")).toBe("120");
    expect(await held.text()).toContain("used up until Mon 16:00");
    expect(env.seen).toHaveLength(1); // never went out
    expect(observed).toHaveLength(1);
    hold = undefined;
    expect((await env.call(env.chair)).status).toBe(200);
    expect(observed).toHaveLength(2);
    // A new TLS host set makes a new interceptor: the same meter stays on it.
    const other = { ...env.spec, intercept: [env.target, { host: "example.test", port: 443 }] };
    await env.reconcile([other]);
    hold = { reason: "still used up" };
    expect((await env.call(env.chair)).status).toBe(429);
    expect(env.log()).toContain("still used up");
  } finally { await env.stop(); }
});

test("the gateway judges a bot and a sideworker by their house's rule, a scout and a sign-in VM each by its own", async () => {
  const env = await setup();
  const servers = [0, 1, 2].map(() => net.createServer((socket) => socket.pipe(socket)));
  try {
    const [house, scout, utility] = await Promise.all(servers.map(async (server) => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return (server.address() as net.AddressInfo).port;
    }));
    const only = (port: number) => ({ kind: "allowlist" as const, allow: [{ host: "localhost", port }] });
    const specs: SubjectSpec[] = [
      { subject: { kind: "house", name: "work" }, policy: only(house!), intercept: [] },
      { subject: { kind: "agent", house: "work", pet: "sc-1", role: "scout" }, policy: only(scout!), intercept: [] },
      { subject: { kind: "agent", house: "household-auth", pet: "u-1", role: "utility" }, policy: only(utility!), intercept: [] },
    ];
    const callers = { sibling: { house: "work", pet: "sibling" }, helper: { house: "work", pet: "helper" }, "sc-1": { house: "work", pet: "sc-1" }, "u-1": { house: "household-auth", pet: "u-1" } };
    const tokens = Object.fromEntries(Object.entries(callers).map(([name, identity]) => [name, env.tokens.tokenFor(identity)]));
    await env.reconcile(specs, { pets: Object.values(callers).map((identity) => ({ ...identity, credentials: [] })), secrets: {} });
    const reached = async (name: string) => {
      const answers = await Promise.all([house, scout, utility].map((port) => connectAnswer(env.plane.proxyPort, tokens[name]!, `localhost:${port}`)));
      return answers.map((answer) => answer.startsWith("HTTP/1.1 200") ? "allow" : answer.startsWith("HTTP/1.1 403") ? "deny" : answer);
    };
    expect(await reached("sibling")).toEqual(["allow", "deny", "deny"]);
    expect(await reached("helper")).toEqual(["allow", "deny", "deny"]);
    expect(await reached("sc-1")).toEqual(["deny", "allow", "deny"]);
    expect(await reached("u-1")).toEqual(["deny", "deny", "allow"]);
    await waitFor(() => env.log().includes("scout 'work'") && env.log().includes("household 'household-auth'"));
    expect(JSON.parse(env.log()).filter((entry: ProxyLogEntry) => entry.pet === "sc-1").map((entry: ProxyLogEntry) => entry.subject)).toContainEqual({ kind: "agent", house: "work", pet: "sc-1", role: "scout" });
  } finally {
    await env.stop();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
});

test("a scout's grant on its own rule opens its tunnel, never a housemate's, and its expiry closes the tunnel", async () => {
  const env = await setup();
  const server = net.createServer((socket) => socket.pipe(socket));
  const tunnels: Awaited<ReturnType<typeof rawTunnel>>[] = [];
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const scout = { house: "work", pet: "sc-1" };
    const token = env.tokens.tokenFor(scout);
    const expiresAt = Date.now() + 500;
    // An exact entry with no reach of its own, as in the grant tests above: the per-agent mechanism alone.
    const own: SubjectSpec = { subject: { kind: "agent", ...scout, role: "scout" }, policy: { kind: "allowlist", allow: [] }, grants: [{ pet: "sc-1", entry: { host: "localhost", port, expiresAt } }], intercept: [] };
    const house: SubjectSpec = { ...env.spec, policy: { kind: "allowlist", allow: [] }, intercept: [] };
    await env.reconcile([house, own], { ...env.keys, pets: [...env.keys.pets, { ...scout, credentials: [] }] });
    tunnels.push(await rawTunnel(env.plane.proxyPort, token, port));
    await tunnels[0]!.echo("the scout's grant");
    expect(await connectAnswer(env.plane.proxyPort, env.sibling, `localhost:${port}`)).toEndWith("\r\n\r\nHousehold: not allowed by the network policy\n");
    await waitFor(() => tunnels[0]!.closed, 5000);
    expect(Date.now()).toBeGreaterThanOrEqual(expiresAt);
    expect(await connectAnswer(env.plane.proxyPort, token, `localhost:${port}`)).toStartWith("HTTP/1.1 403");
  } finally {
    for (const tunnel of tunnels) tunnel.socket.destroy();
    await env.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a source's secret through the gateway: filled on the hosts its source names, its placeholder refused (403) on the secret's others, never sent on", async () => {
  // The gateway's meter asks the sources' frame, as the daemon wires it.
  let values: SourceValues | undefined;
  const env = await setup(undefined, { tokenComing: (secret, signal) => values!.outlook(secret, signal) });
  try {
    const here = `localhost:${env.target.port}`;
    const keeps: SourceOut[] = [];
    const provider = (id: string, hosts: string[]): SourceProvider => ({
      plugin: "vault", pluginLabel: "Vault plugin", id, label: id, hosts, active: true, generation: 1, run: (_what, fn) => fn(),
      contribution: { id, flows: {}, accounts: () => [{ id: "acct-1", account: "acct-1", accountId: "acct-1", services: [], writable: [] }], keep: (_generation, _refs, out) => { keeps.push(out); } },
    });
    // "near" gives values for this host; "far" only for another, which its secret names besides this one.
    const sources = [provider("near", [here]), provider("far", ["api.vault-fixture.com"])];
    values = new SourceValues({ directory: env.options.gatewaySecretsDir, sources: () => sources, log: { info: () => {}, warn: () => {} }, mark: () => {} });
    const secret = (name: string, source: string, hosts: Endpoint[]) => ({ name, value: `household-source:${source}:acct-1`, hosts, header: "authorization", env: `${name.toUpperCase()}_TOKEN` });
    const secrets = [secret("near", "near", [env.target]), secret("far", "far", [env.target, { host: "api.vault-fixture.com", port: 443 }])];
    const houses = [{ name: "work", secrets }] as unknown as House[];
    const placed = [{ house: "work", pet: "sibling", agent: { credentialHeaders: [] }, key: "none", keyUse: { wire: [] }, secrets: secrets.map(({ name, hosts, header, env: variable }) => ({ name, hosts, header, env: variable, placeholder: `household-secret-${name}` })) }] as unknown as PlacedPet[];
    const stage = values.prepare(houses);
    const credentials = petKeys(placed, [], new Map(), houses, stage);
    await env.reconcile([env.spec], credentials);
    stage.commit(credentials);
    // Both sources publish: each secret's file holds its value.
    const ref = (name: string): SourceRef => ({ target: "secret", house: "work", secret: name, account: "acct-1" });
    keeps[0]!.publish(ref("near"), "near-token-0123456789");
    keeps[1]!.publish(ref("far"), "far-token-0123456789");
    expect(readFileSync(join(env.options.gatewaySecretsDir, "secret.work.far"), "utf8")).toBe("far-token-0123456789");
    // On this host "near" is filled; "far"'s placeholder is refused at the gateway, its value never sent.
    env.seen.length = 0;
    expect((await env.call(env.sibling, "/near", { authorization: "Bearer household-secret-near" })).status).toBe(200);
    const refused = await env.call(env.sibling, "/far", { authorization: "Bearer household-secret-far" });
    expect([refused.status, await refused.text()]).toEqual([403, `Household gateway: ${SOURCE_NOT_FOR_HOST}\n`]);
    expect(env.seen.map(({ path, headers }) => `${path} ${headers.authorization}`)).toEqual(["/near Bearer near-token-0123456789"]);
    // Its rule on its source's own host names its real file; the one here, a file never written.
    const rules = credentials.pets[0]!.credentials.filter((rule) => rule.match === "household-secret-far");
    expect(rules.map(({ target, secret: file, managed }) => ({ target, file, managed }))).toEqual([
      { target: env.target, file: "unfilled.work.far", managed: true },
      { target: { host: "api.vault-fixture.com", port: 443 }, file: "secret.work.far", managed: true },
    ]);
    expect(existsSync(join(env.options.gatewaySecretsDir, "unfilled.work.far"))).toBe(false);
    expect(env.log()).not.toContain("far-token");
  } finally { values?.stop(); await env.stop(); }
});

test("H18: a source's bound secret through the real interceptor: its rule's binding reaches the keeper (initially and after a renewal); a stale binding is refused, never sent on", async () => {
  // The meter as the daemon wires it: every argument forwarded, each binding it was asked with recorded.
  let values: SourceValues | undefined;
  const asked: (string | undefined)[] = [];
  const env = await setup(undefined, { tokenComing: (secret, signal, binding) => { asked.push(binding); return values!.outlook(secret, signal, binding); } });
  try {
    const here = `localhost:${env.target.port}`;
    const keeps: SourceOut[] = [];
    const provider: SourceProvider = {
      plugin: "vault", pluginLabel: "Vault plugin", id: "near", label: "near", hosts: [here], active: true, generation: 1, run: (_what, fn) => fn(),
      contribution: { id: "near", flows: {}, accounts: () => [{ id: "acct-1", account: "acct-1", accountId: "acct-1", services: [], writable: [] }], keep: (_generation, _refs, out) => { keeps.push(out); } },
    };
    // The account's settled revision, moved when it is removed and added again.
    let revision = 1;
    values = new SourceValues({
      directory: env.options.gatewaySecretsDir, sources: () => [provider], log: { info: () => {}, warn: () => {} }, mark: () => {},
      binding: (source, house, secret, account) => `${house}/${source.plugin}/${account}#${revision}/${secret}`,
    });
    const secrets = [{ name: "gh", value: "household-source:near:acct-1", hosts: [env.target], header: "authorization", env: "GH_TOKEN" }];
    const houses = [{ name: "work", secrets }] as unknown as House[];
    const placed = [{ house: "work", pet: "sibling", agent: { credentialHeaders: [] }, key: "none", keyUse: { wire: [] }, secrets: secrets.map(({ name, hosts, header, env: variable }) => ({ name, hosts, header, env: variable, placeholder: `household-secret-${name}` })) }] as unknown as PlacedPet[];
    const apply = async () => {
      const stage = values!.prepare(houses);
      const credentials = petKeys(placed, [], new Map(), houses, stage);
      await env.reconcile([env.spec], credentials);
      stage.commit(credentials);
      return credentials;
    };
    const credentials = await apply();
    const bound = credentials.pets[0]!.credentials.find((rule) => rule.match === "household-secret-gh")!.binding!;
    expect(bound).toBe("work/vault/acct-1#1/gh");
    const ref: SourceRef = { target: "secret", house: "work", secret: "gh", account: "acct-1" };
    const call = () => env.call(env.sibling, "/gh", { authorization: "Bearer household-secret-gh" });
    // A renewal under way, no value yet: held, then filled; the binding asked with each time (before the hold, after
    // it, and once more right before the request goes).
    let renewed!: () => void;
    keeps.at(-1)!.renewing(ref, new Promise<void>((resolve) => { renewed = resolve; }));
    env.seen.length = 0;
    const pending = call();
    await waitFor(() => asked.length >= 1, 5000);
    keeps.at(-1)!.publish(ref, "bound-token-first-0123456789");
    renewed();
    expect((await pending).status).toBe(200);
    expect(asked).toEqual([bound, bound, bound]);
    // A bound request: filled, sent on to the upstream.
    expect((await call()).status).toBe(200);
    expect(env.seen.map(({ path, headers }) => `${path} ${headers.authorization}`)).toEqual(["/gh Bearer bound-token-first-0123456789", "/gh Bearer bound-token-first-0123456789"]);
    expect(asked.at(-1)).toBe(bound);
    // The account removed and added again, not applied yet: its rule's binding is stale; refused, its file never sent.
    revision = 2;
    const stale = await call();
    expect(stale.status).toBe(503);
    // Its rule made again but the gateway still holding the earlier one: that rule's binding is ended (403).
    const stage = values.prepare(houses);
    stage.commit(petKeys(placed, [], new Map(), houses, stage));
    const ended = await call();
    expect(ended.status).toBe(403);
    expect(env.seen).toHaveLength(2);
    expect(env.log()).not.toContain("bound-token");
  } finally { values?.stop(); await env.stop(); }
});

test("a sign-in's key through the real interceptor, from SourceValues: its token swapped in; between tokens held while a renewal is under way (5 s at most), then 503 with retry-after 10; 403 once it ended, or its source is off", async () => {
  let values: SourceValues | undefined;
  const env = await setup(undefined, { tokenComing: (secret, signal, binding) => values!.outlook(secret, signal, binding) });
  try {
    let on = true;
    let keeper!: KeeperOptions;
    const source = keeperSource("hold-signin", async (options) => { keeper = options; await options.onToken("sub", "live-token-0123456789"); return { stop() {} }; }, "harness holder");
    values = new SourceValues({ directory: env.options.gatewaySecretsDir, sources: () => [], log: { info: () => {}, warn: () => {}, error: () => {} }, mark: () => {}, keySources: [{ ...source, active: () => on }] });
    const wire = [{ target: env.target, header: "authorization" as const, prefix: "Bearer " }];
    const agent = { credentialHeaders: [], accepts: [{ source: "hold-signin", marker: { prefix: "hold-signin:", account: (value: string) => value.slice("hold-signin:".length) || undefined, label: "Hold sign-in" }, kind: "sign-in", env: () => ({}), wire, withoutToken: "empty" }] } as unknown as AgentAdapter;
    const placed = [{ house: "work", pet: "sibling", agent, key: "sub", keyUse: { kind: "sign-in", env: {}, wire }, model: "fixture" }] as unknown as PlacedPet[];
    const keys = [{ name: "sub", provider: "anthropic" as const, value: "hold-signin:acct-1" }];
    const stage = values.prepare([], undefined, undefined, { placed, keys });
    const { credentials } = await stage.signins;
    const published = credentials(placed);
    expect(published.pets[0]!.credentials).toEqual([{ target: env.target, header: "authorization", prefix: "Bearer ", secret: "key.sub", strip: ["authorization"], managed: true }]);
    await env.reconcile([env.spec], published);
    stage.commit(published);
    const answer = async () => {
      const response = await env.call(env.sibling, "/v1/messages");
      return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.text() };
    };
    // A token: swapped in.
    env.seen.length = 0;
    expect((await answer()).status).toBe(200);
    // Withdrawn while a renewal is under way: held, and sent with the token the renewal brings.
    await keeper.onToken("sub", undefined);
    keeper.renewing!("sub", true);
    setTimeout(() => { void keeper.onToken("sub", "renewed-token-0123456789"); }, 100);
    expect((await answer()).status).toBe(200);
    keeper.renewing!("sub", false);
    expect(env.seen.map(({ headers }) => headers.authorization)).toEqual(["Bearer live-token-0123456789", "Bearer renewed-token-0123456789"]);
    // A renewal that does not end in time: held 5 s, no longer, then 503 with when to try again.
    await keeper.onToken("sub", undefined);
    keeper.renewing!("sub", true);
    const unavailable = { status: 503, retryAfter: "10", body: `Household gateway: ${TOKEN_UNAVAILABLE}\n` };
    let started = Date.now();
    expect(await answer()).toEqual(unavailable);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4900);
    expect(Date.now() - started).toBeLessThan(9000);
    keeper.renewing!("sub", false);
    await Bun.sleep(0);
    // None under way: told at once.
    started = Date.now();
    expect(await answer()).toEqual(unavailable);
    expect(Date.now() - started).toBeLessThan(2000);
    // Ended: refused at once, not told to try again.
    keeper.ended!("sub");
    expect(await answer()).toEqual({ status: 403, retryAfter: null, body: `Household gateway: ${SIGNIN_ENDED}\n` });
    // Its source off: refused at once, in its own words.
    on = false;
    expect(await answer()).toEqual({ status: 403, retryAfter: null, body: `Household gateway: ${SIGNIN_SOURCE_OFF}\n` });
    // Nothing of the refusals reached upstream.
    expect(env.seen).toHaveLength(2);
    expect(env.log()).not.toContain("token-0123456789");
  } finally { values?.stop(); await env.stop(); }
}, 20_000);

test("a sign-in's key whose source is turned off through the real interceptor: a token in force is refused at once (never sent), and a request held for a renewal is refused once the hold ends, never sent with what came late", async () => {
  let values: SourceValues | undefined;
  const env = await setup(undefined, { tokenComing: (secret, signal, binding) => values!.outlook(secret, signal, binding) });
  try {
    let on = true;
    let keeper!: KeeperOptions;
    const source = keeperSource("hold-signin", async (options) => { keeper = options; await options.onToken("sub", "live-token-0123456789"); return { stop() {} }; }, "harness holder");
    values = new SourceValues({ directory: env.options.gatewaySecretsDir, sources: () => [], log: { info: () => {}, warn: () => {}, error: () => {} }, mark: () => {}, keySources: [{ ...source, active: () => on }] });
    const wire = [{ target: env.target, header: "authorization" as const, prefix: "Bearer " }];
    const agent = { credentialHeaders: [], accepts: [{ source: "hold-signin", marker: { prefix: "hold-signin:", account: (value: string) => value.slice("hold-signin:".length) || undefined, label: "Hold sign-in" }, kind: "sign-in", env: () => ({}), wire, withoutToken: "empty" }] } as unknown as AgentAdapter;
    const placed = [{ house: "work", pet: "sibling", agent, key: "sub", keyUse: { kind: "sign-in", env: {}, wire }, model: "fixture" }] as unknown as PlacedPet[];
    const stage = values.prepare([], undefined, undefined, { placed, keys: [{ name: "sub", provider: "anthropic" as const, value: "hold-signin:acct-1" }] });
    const published = (await stage.signins).credentials(placed);
    await env.reconcile([env.spec], published);
    stage.commit(published);
    const answer = async () => {
      const response = await env.call(env.sibling, "/v1/messages");
      return { status: response.status, body: await response.text() };
    };
    env.seen.length = 0;
    expect((await answer()).status).toBe(200);
    // Live, then off: its file still holds the token, which is never sent.
    on = false;
    expect(await answer()).toEqual({ status: 403, body: `Household gateway: ${SIGNIN_SOURCE_OFF}\n` });
    // Held, then off: a renewal under way holds the request; the source goes off and the renewal ends with a token.
    on = true;
    await keeper.onToken("sub", undefined);
    keeper.renewing!("sub", true);
    setTimeout(() => { on = false; void Promise.resolve(keeper.onToken("sub", "late-token-0123456789")).then(() => keeper.renewing!("sub", false)); }, 200);
    const started = Date.now();
    expect(await answer()).toEqual({ status: 403, body: `Household gateway: ${SIGNIN_SOURCE_OFF}\n` });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(env.seen.map(({ headers }) => headers.authorization)).toEqual(["Bearer live-token-0123456789"]);
    expect(env.log()).not.toContain("token-0123456789");
  } finally { values?.stop(); await env.stop(); }
}, 20_000);

/** A bot on key "sub" of source `source` (marker `prefix`), its wire this setup's upstream; and one placement of it as the daemon makes it. */
function signinPlacement(env: Awaited<ReturnType<typeof setup>>, values: SourceValues, source: string, marker: { prefix: string; account(value: string): string | undefined; label: string }, value: string) {
  const wire = [{ target: env.target, header: "authorization" as const, prefix: "Bearer " }];
  const agent = { credentialHeaders: [], accepts: [{ source, marker, kind: "sign-in", env: () => ({}), wire, withoutToken: "empty" }] } as unknown as AgentAdapter;
  const placed = [{ house: "work", pet: "sibling", agent, key: "sub", keyUse: { kind: "sign-in", env: {}, wire }, model: "fixture" }] as unknown as PlacedPet[];
  const keys = [{ name: "sub", provider: "anthropic" as const, value }];
  return async (between?: () => Promise<void> | void) => {
    const stage = values.prepare([], undefined, undefined, { placed, keys });
    const published = (await stage.signins).credentials(placed);
    await env.reconcile([env.spec], published);
    await between?.();
    stage.commit(published);
  };
}

test("a sign-in's token that ran out by the commit, whose corrective write fails, is never sent from the file the apply left: 503 until a token comes, 403 once its sign-in ended", async () => {
  let values: SourceValues | undefined;
  const env = await setup(undefined, { tokenComing: (secret, signal, binding, value) => values!.outlook(secret, signal, binding, value) });
  try {
    let out!: SourceOut;
    const source: KeySource = { id: "hold-signin", keep: (_generation, refs, given) => { out = given; given.publish(refs[0]!, "short-token-0123456789", Date.now() + 600); }, stop: () => {} };
    values = new SourceValues({ directory: env.options.gatewaySecretsDir, sources: () => [], log: { info: () => {}, warn: () => {}, error: () => {} }, mark: () => {}, keySources: [source], writeRetryMs: { base: 100, max: 100 } });
    const place = signinPlacement(env, values, "hold-signin", { prefix: "hold-signin:", account: (value) => value.slice("hold-signin:".length) || undefined, label: "Hold sign-in" }, "hold-signin:acct-1");
    const blocker = join(env.options.gatewaySecretsDir, ".key.sub.tmp");
    // The apply writes the snapshot's token; it runs out before the commit, whose own write fails.
    await place(async () => { await Bun.sleep(800); mkdirSync(blocker, { recursive: true }); });
    const file = () => readFileSync(join(env.options.gatewaySecretsDir, "key.sub"), "utf8");
    const answer = async () => {
      const response = await env.call(env.sibling, "/v1/messages");
      return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.text() };
    };
    try {
      expect([file(), values.hasToken("sub")]).toEqual(["short-token-0123456789", false]);
      env.seen.length = 0;
      expect(await answer()).toEqual({ status: 503, retryAfter: "10", body: `Household gateway: ${TOKEN_UNAVAILABLE}\n` });
      out.ended({ target: "key", key: "sub", account: "acct-1" });
      expect(await answer()).toEqual({ status: 403, retryAfter: null, body: `Household gateway: ${SIGNIN_ENDED}\n` });
    } finally { rmSync(blocker, { recursive: true, force: true }); }
    // Tried again until it can: the file corrected, still refused.
    await waitFor(() => file() === "", 3000);
    expect((await answer()).status).toBe(403);
    expect(env.seen).toEqual([]);
  } finally { values?.stop(); await env.stop(); }
}, 20_000);

test("Claude's own renewal VM placing itself (a reload) keeps the hold on that renewal: a request just after its commit is held, then sent with the renewed token", async () => {
  let values: SourceValues | undefined;
  const env = await setup(undefined, { tokenComing: (secret, signal, binding, value) => values!.outlook(secret, signal, binding, value) });
  try {
    const account = { email: "me@example.com", orgId: "org-1" };
    const credentials = (access: string, expiresAt: number) => ({ accessToken: `sk-ant-oat01-${access}`, refreshToken: `sk-ant-ort01-${access}`, expiresAt, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3_600_000, scopes: ["user:inference"] });
    const store = new SigninStore(join(tempDir(), "claude-auth"));
    // Its token has run out: the keeper in force renews it.
    await store.save("sub", credentials("old", Date.now() - 1000), account);
    let launched = 0;
    let placedAgain = false;
    let place!: (between?: () => Promise<void> | void) => Promise<void>;
    const launch = async (): Promise<SigninVm> => {
      launched++;
      // As the daemon boots a sign-in VM: its network subject placed first, by a reload of its own.
      await place();
      placedAgain = true;
      return {
        exec: async (command) => {
          const words = command.join(" ");
          if (words.startsWith("sh -c")) return { ok: true, output: "" };
          if (command[0] === "cat") { await Bun.sleep(400); return { ok: true, output: credentialsFile(credentials("new", Date.now() + 8 * 3_600_000)) }; }
          if (words.includes("claude auth status")) return { ok: true, output: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", ...account }) };
          return { ok: false, output: "" };
        },
        close: async () => { await Bun.sleep(1200); },
      };
    };
    const state = new SigninState();
    values = new SourceValues({
      directory: env.options.gatewaySecretsDir, sources: () => [], log: { info: () => {}, warn: () => {}, error: () => {} }, mark: () => {},
      keySources: [keeperSource(claudeSignin.id, (options: KeeperOptions) => startClaudeRefresh(options, { store, state, launch }), "harness claude-code-tmux")],
    });
    place = signinPlacement(env, values, claudeSignin.id, claudeSignin.marker, "claude-signin:org-1");
    await place();
    await waitFor(() => placedAgain, 5000);
    env.seen.length = 0;
    const started = Date.now();
    const response = await env.call(env.sibling, "/v1/messages");
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(env.seen.map(({ headers }) => headers.authorization)).toEqual(["Bearer sk-ant-oat01-new"]);
    expect(launched).toBe(1);
  } finally { values?.stop(); await env.stop(); }
}, 20_000);
