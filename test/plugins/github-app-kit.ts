import { createPublicKey, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { placePets } from "../../src/app/agents";
import { withClaudeCode } from "./claude-code-kit";
import { LEGACY_CONNECTOR_LISTS } from "../../src/app/connectors";
import { configCheck } from "../../src/app/kinds";
import { petKeys } from "../../src/app/keys";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { bundledFiles, LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import { SourceAccounts } from "../../src/app/source-accounts";
import { SourceValues } from "../../src/app/source-values";
import { legacyConnectorKey } from "../../src/core/connector-lists";
import type { Household } from "../../src/core/household";
import type { Cancel, PluginContext } from "../../src/core/plugin";
import { ConfigStore } from "../../src/infra/config-store";
import type { OutboundDialer } from "../../src/infra/outbound";
import { pruneSecrets, writeSecrets } from "../../src/infra/secrets";
import { SqliteStore } from "../../src/infra/sqlite-store";
import manifest from "../../src/plugins/github-app/package.json" with { type: "json" };
import { githubAppSource, type Clock } from "../../src/plugins/github-app/source.ts";
import { tempDir } from "../helpers";
import { withHttpKinds, withHttpPlatforms } from "./http-channel-kit";

/*
 * The GitHub App plugin under test: its real code (src/plugins/github-app), bundled, in a real plugin host with core's
 * credential-source frame (`SourceValues`, `SourceAccounts`), GitHub itself a fake (`GitHubFake`) under `ctx.net`'s rules:
 * every request the plugin makes goes through the host's checks (declared hosts, screened addresses) to the fake's
 * dialer, never to GitHub. Keys are made here (`node:crypto`), ids are made up; time is the test's (`FakeClock`).
 */

/** Where api.github.com resolves under test: a public address, never dialed (the fake answers in memory). */
export const GITHUB_ADDRESS = "140.82.112.6";
/** The App and installation of the tests: made-up numbers. */
export const APP_ID = "1000001";
export const INSTALLATION = "2000002";

/** A new RSA key pair as GitHub would give an App (`bits`, 2048 unless said): its private key as PEM (PKCS#1, as GitHub's .pem). */
export function appKey(bits = 2048): { pem: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  return { pem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(), publicKey };
}

/** The test's time: the plugin's clock and timers, moved on by the test (`advance` runs every timer due). */
export class FakeClock implements Clock {
  private timers: { at: number; fn: () => void; id: number }[] = [];
  private next = 0;
  constructor(public time = Date.UTC(2026, 11, 26, 9, 0, 0)) {}
  now = (): number => this.time;
  timeout = (fn: () => void, ms: number): Cancel => {
    const id = ++this.next;
    this.timers.push({ at: this.time + ms, fn, id });
    return () => { this.timers = this.timers.filter((each) => each.id !== id); };
  };
  /** When the next timer is due, if any. */
  pending(): number[] { return this.timers.map((each) => each.at - this.time).sort((a, b) => a - b); }
  /** Moves on by `ms`, running each timer as its time comes (in order), and waits for what they start. */
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (;;) {
      const due = this.timers.filter((each) => each.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((each) => each !== due);
      this.time = due.at;
      due.fn();
      await settle();
    }
    this.time = end;
    await settle();
  }
}

/** Lets what is under way (a mint's requests, their answers) run to its end. */
export const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((resolve) => setImmediate(resolve)); };

/** One request as it reached the fake: on the wire, after the host's rules. */
export interface GitHubRequest { method: string; url: string; headers: Record<string, string>; body: string }

/** A JWT's parts, decoded: what the fake checked. */
export interface SeenJwt { header: Record<string, unknown>; payload: { iat: number; exp: number; iss: string }; verified: boolean }

/** GitHub, faked: its installations (each with its App's public key), the tokens it minted, and everything it received. */
export class GitHubFake {
  readonly received: GitHubRequest[] = [];
  readonly jwts: SeenJwt[] = [];
  /** By installation, its App and that App's public key. */
  readonly installations = new Map<string, { appId: string; publicKey: KeyObject; login: string; alsoKeys?: KeyObject[] }>();
  minted = 0;
  /** Answers the next mints with this status (and a message) while set. */
  refuse?: { status: number; message: string };
  /** How long its tokens last (ms). */
  lifetime = 60 * 60_000;
  /** How many requests reached it (counted before `gate`). */
  dialed = 0;
  /** Its answers wait for this while set (a mint under way, as long as the test likes). */
  gate?: Promise<void>;

  constructor(private readonly clock: { now(): number } = { now: () => Date.now() }) {}

  /** The token it minted `n`th: recognisable, long enough to be redacted. */
  static token(n: number): string { return `ghs_fakeInstallationToken${String(n).padStart(4, "0")}abcdefghij`; }

  private jwtOf(header: string | undefined): SeenJwt | undefined {
    const jwt = /^Bearer (.+)$/.exec(header ?? "")?.[1];
    const [h, p, s] = jwt?.split(".") ?? [];
    if (!h || !p || !s) return undefined;
    const payload = JSON.parse(Buffer.from(p, "base64url").toString()) as SeenJwt["payload"];
    const app = [...this.installations.values()].find((each) => each.appId === payload.iss);
    // An App may have several keys at once (GitHub lets it): a JWT signed by any of them is its own.
    const verified = !!app && [app.publicKey, ...(app.alsoKeys ?? [])].some((key) => verify("sha256", Buffer.from(`${h}.${p}`), key, Buffer.from(s, "base64url")));
    const seen = { header: JSON.parse(Buffer.from(h, "base64url").toString()) as Record<string, unknown>, payload, verified };
    this.jwts.push(seen);
    return seen;
  }

  handle(request: GitHubRequest): Response {
    this.received.push(request);
    const url = new URL(request.url);
    const jwt = this.jwtOf(request.headers.authorization);
    const now = Math.floor(this.clock.now() / 1000);
    // As GitHub: a JWT signed by the installation's App, issued before now, not expired, at most ten minutes long.
    const installation = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(url.pathname);
    const known = installation ? this.installations.get(installation[1]!) : undefined;
    if (!jwt?.verified || !known || known.appId !== jwt.payload.iss || jwt.payload.iat > now || jwt.payload.exp <= now || jwt.payload.exp - jwt.payload.iat > 600) return Response.json({ message: "A JSON web token could not be decoded" }, { status: 401 });
    if (installation![2] && request.method === "POST") {
      if (this.refuse) return Response.json({ message: this.refuse.message }, { status: this.refuse.status });
      return Response.json({ token: GitHubFake.token(++this.minted), expires_at: new Date(this.clock.now() + this.lifetime).toISOString() }, { status: 201 });
    }
    if (request.method === "GET") return Response.json({ id: Number(installation![1]), account: { login: known.login } });
    return Response.json({ message: "Not Found" }, { status: 404 });
  }

  /** The mints it was asked for, each with its body (what it was narrowed to). */
  mints(): { installation: string; body: unknown }[] {
    return this.received.filter((each) => each.method === "POST").map((each) => ({ installation: /installations\/(\d+)/.exec(each.url)![1]!, body: each.body ? JSON.parse(each.body) : undefined }));
  }

  /** What the host dials for `ctx.net`: api.github.com only, answered by this fake in memory. */
  dialer(): OutboundDialer {
    return {
      fetch: async (target, request) => {
        if (target.serverName !== "api.github.com") throw new Error(`connection refused (${target.serverName})`);
        const body = request.body === null ? "" : request.body instanceof ReadableStream ? await new Response(request.body).text() : new TextDecoder().decode(request.body);
        const headers = Object.fromEntries([...request.headers].map(([name, value]) => [name.toLowerCase(), value]));
        request.signal.throwIfAborted();
        this.dialed++;
        if (this.gate) await this.gate;
        return this.handle({ method: request.method, url: `https://${target.authority}${request.path}`, headers, body });
      },
      socket: () => { throw new Error("GitHub's fake opens no socket"); },
    };
  }

  /** The outbound seam: api.github.com resolves to a public address, dialed into this fake. */
  outbound() {
    return { resolve: async () => [GITHUB_ADDRESS], ownAddresses: () => [], dialer: this.dialer() };
  }
}

/** The GitHub App plugin as Household bundles it, on the test's clock (`clock`; none: the plugin's own). */
export function githubAppBundled(clock?: Clock, capture?: (ctx: PluginContext) => void): BundledPlugin {
  return {
    manifest, files: () => bundledFiles("github-app"),
    load: async () => {
      const plugin = await import("../../src/plugins/github-app/daemon.ts");
      return { ...plugin, activate: (ctx: PluginContext) => { capture?.(ctx); return clock ? { credentialSources: [githubAppSource(ctx, clock)] } : plugin.activate(ctx); } };
    },
  };
}

const KEY = "sk-ant-oat01-github-app-kit-test-key";
const CONFIG = `version: 4\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: claude}\n  play:\n    network: {allow: []}\n    pets:\n      cat: {key: claude}\n`;

/**
 * The plugin in a plugin host over one database (on disk), with core's frame for its source, GitHub faked, the test's
 * clock; workspaces `work` and `play`. `apply` is one reload's apply as the daemon does it. Stopped by `stop`.
 */
/** `database`: an earlier kit's (stopped), as a new daemon process opens it again. */
export async function githubKit(options: { enabled?: boolean; hostClock?: boolean; database?: string } = {}) {
  const clock = new FakeClock();
  const github = new GitHubFake(clock);
  const dir = tempDir();
  const database = options.database ?? join(dir, "household.db");
  const store = new SqliteStore(database);
  const lines: string[] = [];
  const directory = tempDir();
  const contexts: PluginContext[] = [];
  const stateDir = tempDir();
  let values: SourceValues | undefined;
  let accounts: SourceAccounts | undefined;
  const host = new PluginHost({
    stateDir, version: "0.24.0", bundled: [githubAppBundled(clock, (ctx) => { contexts.push(ctx); })], records: store.plugins, legacy: LEGACY_GRANTS,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) }, redact: (text) => text,
    reservedIds: () => [], houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    coreNames: () => ({ kinds: [], platforms: [], connectors: ["mail", "whatsapp"], credentialSources: [] }),
    kv: store, connectorLists: new Map([...LEGACY_CONNECTOR_LISTS].map(([kind, shape]) => [legacyConnectorKey(kind), shape])),
    storage: store.pluginStorage(() => join(dir, "aside.db")),
    outbound: github.outbound(), timeouts: { refreshWindow: 0 }, ...(options.hostClock ? { now: clock.now } : {}),
    credentialSources: { register: (plugin) => values!.register(plugin), active: (plugin) => accounts!.reconcile(plugin), ended: (plugin, how) => values!.ended(plugin, how) },
  });
  const marks: { slot: string; value: string; expiresAt?: number }[] = [];
  values = new SourceValues({
    directory, sources: () => host.credentialSources(),
    log: { info: (text) => lines.push(text), warn: (text) => lines.push(text) },
    mark: (plugin, slot, value, expiresAt) => { marks.push({ slot, value, ...(expiresAt === undefined ? {} : { expiresAt }) }); host.markFor(plugin, slot, value, expiresAt); },
    now: clock.now, binding: (provider, house, secret, account) => accounts!.binding(provider, house, secret, account),
  });
  accounts = new SourceAccounts({
    sources: () => host.credentialSources(),
    mark: (plugin, slot, value) => host.markFor(plugin, slot, value), unmark: (plugin, slot) => host.releaseFor(plugin, slot),
    trouble: (plugin, reason) => host.troubleFor(plugin, reason), redact: (text) => host.redactMarked(text), log: (line) => lines.push(line),
    houses: store.sourceHouses, changing: (plugin, source, house, account) => values!.changing(plugin, source, house, account),
  });
  host.discover();
  await host.prepare(options.enabled === false ? undefined : { "github-app": { enabled: true } });
  host.parsed();
  await host.activateAll();
  const configPath = join(tempDir(), "household.yaml");
  writeFileSync(configPath, CONFIG);
  const config = new ConfigStore(configPath, withHttpKinds, [], configCheck(withClaudeCode(), undefined, withHttpPlatforms));
  let applied: ReturnType<typeof petKeys> | undefined;
  /**
   * One apply as the daemon does it, in two steps (a reload held between them): prepare and the credentials, then the
   * gateway's files written and pruned, and the commit.
   */
  const prepare = async (household?: Household) => {
    const now = household ?? await config.load();
    const stage = values!.prepare(now.houses);
    const credentials = petKeys(placePets(withClaudeCode(), now).placed, now.keys, new Map(), now.houses, stage);
    return {
      credentials,
      commit: async () => {
        writeSecrets(directory, credentials.secrets);
        pruneSecrets(directory, Object.keys(credentials.secrets));
        stage.commit(credentials);
        applied = credentials;
        await settle();
        return credentials;
      },
    };
  };
  /** One apply as the daemon does it: prepare, the credentials, the gateway's files written and pruned, then the commit. */
  const apply = async (household?: Household) => (await prepare(household)).commit();
  /** What the gateway asks of file `file` for a request under the rules last applied (their binding). */
  const outlook = (file: string, signal?: AbortSignal) => values!.outlook(file, signal, applied?.pets.flatMap((pet) => pet.credentials).find((rule) => rule.secret === file)?.binding);
  const file = (name: string) => (existsSync(join(directory, name)) ? readFileSync(join(directory, name), "utf8") : undefined);
  /** The installation the tests use, known to the fake GitHub, with a new key. */
  const installation = (id = INSTALLATION, appId = APP_ID, login = "acme") => {
    const key = appKey();
    github.installations.set(id, { appId, publicKey: createPublicKey(key.pem), login });
    return key;
  };
  /** An installation added to `house` by the source's form, as the admin and the CLI add it. */
  const add = (house: string, fields: Record<string, unknown>) => accounts!.connect("github-app", house, { flow: "form", fields }, accounts!.revision(house));
  /** An account removed by the owner, as the admin and the CLI remove it. */
  const remove = (house: string, account: string, users: readonly string[] = []) => accounts!.remove("github-app", house, account, users, accounts!.revision(house), accounts!.summariesNow(house, [])[0]!.accounts.find((each) => each.id === account)?.version ?? "none");
  const stop = async () => { values!.stop(); await host.stopAll(); store.close(); };
  return { clock, github, host, values, accounts: accounts!, config, store, database, directory, lines, marks, contexts, prepare, apply, outlook, file, installation, add, remove, stop };
}
export type GitHubKit = Awaited<ReturnType<typeof githubKit>>;
