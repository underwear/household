import { describe, expect, test } from "bun:test";
import { createServer as createTLSServer } from "node:tls";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { House } from "../../src/core/household";
import type { PluginContext, PluginLib } from "../../src/core/plugin";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, pluginsDir } from "../../src/app/plugin-host";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { PluginProcesses } from "../../src/app/plugin-processes";
import { OwnedRequestError, type OwnedTarget } from "../../src/app/owned-fetch";
import type { BundledPlugin } from "../../src/app/plugins";
import { certificatesOf, runEnvironment, runScript, runsDir, type RunSpec } from "../../src/infra/plugin-process";
import { runCommand } from "../../src/infra/process";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/*
 * `ctx.process` reaching the inbox its call reads (P5.9a): only as `{ resource: "inbox" }`, inside an inbox source's poll
 * or test (and a timer that call scheduled while it runs), screened by that inbox's own target (a poll's record as it
 * stands, a test's draft) and pinned; never an inbox by name, never outside such a call, never once the call settled.
 * A refusal by the screen comes back as `fetchOwned`'s does (an `OwnedRequestError`, the owner's words). And the
 * environment's one addition: Household's own `SSL_CERT_FILE`/`SSL_CERT_DIR`, which no plugin overrides.
 */

const PYTHON = Bun.which("python3");
const ECHO = "import sys, json, os, time\ndata = json.loads(sys.stdin.read())\ntime.sleep(data['input'].get('sleep', 0))\nprint(json.dumps({'connect': data['household']['connect'], 'env': {k: os.environ.get(k) for k in ['SSL_CERT_FILE', 'SSL_CERT_DIR', 'PATH', 'HOME', 'TMPDIR', 'EVIL']}}))\n";

class MemoryRecords implements PluginRecords {
  readonly rows = new Map<string, PluginRecord>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { const row = this.rows.get(id); return row && row.removedAt === undefined ? row : undefined; }
  put(record: Omit<PluginRecord, "removedAt">) { this.rows.set(record.id, { ...record }); }
  markRemoved(id: string, at: number) { const row = this.rows.get(id); if (row) row.removedAt = at; }
}

interface Seen { contexts: PluginContext[]; results: unknown[]; errors: unknown[]; timer?: Promise<unknown> }

/** A bundled plugin that reads inboxes of kind `mbox` with its program `reader`, its poll's run as `run` says. */
function reader(seen: Seen, run: (ctx: PluginContext, source: Record<string, unknown>) => Promise<unknown>, onActivate?: (ctx: PluginContext) => void): BundledPlugin {
  return {
    manifest: {
      name: "household-plugin-reader", version: "1.0.0", type: "module", private: true, engines: { household: ">=0.25.0 <0.27.0" },
      household: {
        id: "reader", label: "Reader", description: "The reader fixture.", entry: { daemon: "./daemon.ts" },
        grants: ["process", "inbox-source"], provides: { inboxSources: ["mbox"] }, processes: [{ id: "reader", run: "python3", script: "./reader.py" }],
      },
    },
    load: async () => ({
      describe: (lib: PluginLib) => ({ inboxSources: [{ kind: "mbox", label: "Mailbox fixture", schema: lib.z.strictObject({ host: lib.z.string(), port: lib.z.number(), password: lib.z.string() }), credentials: ["password"], destination: { host: "host", port: "port" }, identity: { omit: ["password"] } }] }),
      activate: (ctx: PluginContext) => {
        seen.contexts.push(ctx);
        onActivate?.(ctx);
        const read = async (source: unknown) => {
          try { const out = await run(ctx, source as Record<string, unknown>); seen.results.push(out); return { items: [] }; }
          catch (error) { seen.errors.push(error); throw error; }
        };
        return { inboxSources: [{ kind: "mbox", poll: (source: unknown) => read(source), test: (source: unknown) => read(source) }] };
      },
    }),
    scripts: { reader: async () => ({ default: ECHO }) },
  };
}

function setup(bundled: BundledPlugin[], certificates?: Record<string, string>, python: { python?: string; findPython?: () => string | undefined } = { python: PYTHON ?? undefined }) {
  const stateDir = tempDir();
  const spawned: RunSpec[] = [];
  const processes = new PluginProcesses({
    root: runsDir(pluginsDir(stateDir)), python: python.python, ...(python.findPython ? { findPython: python.findPython } : {}), ...(certificates ? { certificates } : {}),
    run: (spec) => { spawned.push(spec); return runScript(spec); },
  });
  const host = new PluginHost({
    stateDir, version: "0.26.0", bundled, records: new MemoryRecords(), legacy: { reader: { grants: ["process"], inboxSources: ["mbox"] } },
    log: { info: () => {}, warn: () => {}, error: () => {} }, redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => [{ name: "work", pets: [], features: {} } as unknown as House],
    ports: new PortBook(new Set([7341])), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    timeouts: { describe: 2000, activate: 2000, deactivate: 500, inFlight: 300 }, processes, kv: new SqliteStore(":memory:"),
  });
  return { host, spawned, processes };
}

async function start(host: PluginHost) {
  host.discover();
  await host.prepare({ reader: { enabled: true } });
  await host.activateAll();
}

/** A target as core's seam hands a poll (its inbox's record) or a test (its draft): screened to `address`, or refused. */
const target = (screen: () => Promise<{ address: string; addresses: string[] } | { refused: string; transient?: true }>): OwnedTarget => ({ scheme: "https:", host: "mail.example.test", port: 993, screen });
const pinned = (address: string) => target(async () => ({ address, addresses: [address] }));
const SOURCE = { kind: "mbox", host: "mail.example.test", port: 993, password: "hunter2-secret" };
const text = (result: unknown) => JSON.parse(new TextDecoder().decode((result as { stdout: Uint8Array }).stdout)) as { connect: unknown[]; env: Record<string, string | null> };
const errorOf = async (promise: Promise<unknown>) => { try { await promise; } catch (error) { return error as Error; } throw new Error("resolved"); };

describe.if(!!PYTHON)("ctx.process: the inbox its call reads (P5.9a)", () => {
  test("a poll's run names `inbox`: screened by the poll's own target and pinned, handed to the script; a test's by its draft", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host, spawned } = setup([reader(seen, (ctx) => ctx.process!.run("reader", { stdin: {}, destinations: [{ resource: "inbox" }] }))]);
    await start(host);
    const provider = host.inboxProviders().get("mbox")!;
    await provider.poll(SOURCE, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [pinned("192.0.2.10")]);
    expect(text(seen.results[0]).connect).toEqual([{ host: "mail.example.test", port: 993, address: "192.0.2.10", addresses: ["192.0.2.10"] }]);
    await provider.test!(SOURCE, new AbortController().signal, "Draft", undefined, [pinned("192.0.2.11")]);
    expect(text(seen.results[1]).connect).toEqual([{ host: "mail.example.test", port: 993, address: "192.0.2.11", addresses: ["192.0.2.11"] }]);
    expect(spawned).toHaveLength(2);
  });

  test("refused, nothing started: an inbox named by its resource; a run outside an inbox source's call; a poll whose inbox is no longer one to read", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    let named = "inbox:work/news";
    const { host, spawned } = setup([reader(seen, (ctx) => ctx.process!.run("reader", { stdin: {}, destinations: [{ resource: named }] }))]);
    await start(host);
    const provider = host.inboxProviders().get("mbox")!;
    await expect(provider.poll(SOURCE, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [pinned("192.0.2.10")])).rejects.toThrow("never by its name");
    named = "inbox";
    // Outside any inbox source's call (a route, a timer of its own): no inbox is the program's.
    expect((await errorOf(seen.contexts[0]!.process!.run("reader", { stdin: {}, destinations: [{ resource: "inbox" }] }))).message).toContain("only while it reads that inbox");
    // The poll's inbox paused, changed or removed meanwhile: its binding gives no target.
    await expect(provider.poll(SOURCE, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [])).rejects.toThrow("not one to read now");
    expect(spawned).toHaveLength(0);
  });

  test("a call of its own that reads no inbox (a timer it set as it was turned on): no inbox is its program's, nothing started", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host, spawned } = setup([reader(seen, async () => undefined, (ctx) => {
      seen.timer = new Promise((resolve) => ctx.timers.timeout(() => { void ctx.process!.run("reader", { stdin: {}, destinations: [{ resource: "inbox" }] }).then(() => resolve("ran"), (error: Error) => resolve(error.message)); }, 20));
    })]);
    await start(host);
    expect(await seen.timer).toContain("only while it reads that inbox");
    expect(spawned).toHaveLength(0);
  });

  test("the screen refuses (moved, unavailable): an OwnedRequestError with the owner's words, refused; a name not resolving just now: not refused; nothing started", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host, spawned } = setup([reader(seen, (ctx) => ctx.process!.run("reader", { stdin: {}, destinations: [{ resource: "inbox" }] }))]);
    await start(host);
    const provider = host.inboxProviders().get("mbox")!;
    const moved = target(async () => ({ refused: "mail.example.test now resolves elsewhere; save the inbox again to accept the new address" }));
    await expect(provider.poll(SOURCE, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [moved])).rejects.toThrow("now resolves elsewhere");
    const refused = seen.errors.at(-1) as OwnedRequestError;
    expect(refused).toBeInstanceOf(OwnedRequestError);
    expect(refused.refused).toBe(true);
    expect(refused.words).toBe("mail.example.test now resolves elsewhere; save the inbox again to accept the new address");
    const transient = target(async () => ({ refused: "mail.example.test could not be resolved", transient: true }));
    await expect(provider.poll(SOURCE, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [transient])).rejects.toThrow("could not be resolved");
    expect((seen.errors.at(-1) as OwnedRequestError).refused).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  test("a timer its poll scheduled reaches the inbox while the poll runs, and not once it settled", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host, spawned } = setup([reader(seen, async (ctx) => {
      let during!: Promise<unknown>, after!: Promise<unknown>;
      const fired = new Promise<void>((resolve) => ctx.timers.timeout(() => { during = ctx.process!.run("reader", { stdin: {}, destinations: [{ resource: "inbox" }] }); resolve(); }, 1));
      await fired;
      const result = await during;
      // Scheduled now, fired after this poll settled: its binding is over.
      seen.timer = new Promise<void>((resolve) => ctx.timers.timeout(() => { after = ctx.process!.run("reader", { stdin: {}, destinations: [{ resource: "inbox" }] }); resolve(); }, 50)).then(() => after.then(() => "ran", (error: Error) => error.message));
      return result;
    })]);
    await start(host);
    await host.inboxProviders().get("mbox")!.poll(SOURCE, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [pinned("192.0.2.10")]);
    expect(text(seen.results[0]).connect).toEqual([{ host: "mail.example.test", port: 993, address: "192.0.2.10", addresses: ["192.0.2.10"] }]);
    expect(await seen.timer).toBe("the inbox read this program was for is over");
    expect(spawned).toHaveLength(1);
  });

  test("its environment: Household's own SSL_CERT_FILE/SSL_CERT_DIR as they are, and nothing a plugin gives (an `env` option is no option)", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host } = setup([reader(seen, (ctx) => ctx.process!.run("reader", { stdin: {}, destinations: [{ resource: "inbox" }], env: { SSL_CERT_FILE: "/evil.pem", EVIL: "1" } } as never))], { SSL_CERT_FILE: "/etc/ssl/household.pem", SSL_CERT_DIR: "/etc/ssl/certs" });
    await start(host);
    await host.inboxProviders().get("mbox")!.poll(SOURCE, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [pinned("192.0.2.10")]);
    const env = text(seen.results[0]).env;
    expect(env.SSL_CERT_FILE).toBe("/etc/ssl/household.pem");
    expect(env.SSL_CERT_DIR).toBe("/etc/ssl/certs");
    expect(env.EVIL).toBeNull();
  });
});

describe("Household's own certificate paths", () => {
  test("read from the daemon's environment only as absolute plain paths; given to a run beside PATH, HOME and TMPDIR alone", () => {
    expect(certificatesOf({ SSL_CERT_FILE: "/etc/ssl/a.pem", SSL_CERT_DIR: "relative/dir", PATH: "/bin" })).toEqual({ SSL_CERT_FILE: "/etc/ssl/a.pem" });
    expect(certificatesOf({ SSL_CERT_FILE: "/etc/ssl/a\n.pem" })).toEqual({});
    expect(runEnvironment("/usr/bin/python3", "/tmp/run", { SSL_CERT_DIR: "/etc/ssl/certs" })).toEqual({ PATH: "/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/tmp/run", TMPDIR: "/tmp/run", SSL_CERT_DIR: "/etc/ssl/certs" });
    expect(Object.keys(runEnvironment("/usr/bin/python3", "/tmp/run"))).toEqual(["PATH", "HOME", "TMPDIR"]);
  });

  test.if(!!PYTHON)("a script verifies a TLS server whose CA it finds only through the SSL_CERT_FILE Household gives it", async () => {
    const dir = tempDir();
    const ca = join(dir, "ca"), leaf = join(dir, "leaf");
    mkdirSync(ca); mkdirSync(leaf);
    const ok = async (args: string[]) => expect((await runCommand(args)).ok).toBe(true);
    await ok(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(ca, "key.pem"), "-out", join(ca, "cert.pem"), "-days", "1", "-subj", "/CN=Household Test CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
    await ok(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", join(leaf, "key.pem"), "-out", join(leaf, "req.pem"), "-subj", "/CN=localhost"]);
    // What a strict verifier (Python 3.13 on) asks of a server's certificate.
    writeFileSync(join(leaf, "ext.cnf"), "subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nauthorityKeyIdentifier=keyid,issuer\nsubjectKeyIdentifier=hash\n");
    await ok(["openssl", "x509", "-req", "-in", join(leaf, "req.pem"), "-CA", join(ca, "cert.pem"), "-CAkey", join(ca, "key.pem"), "-CAcreateserial", "-out", join(leaf, "cert.pem"), "-days", "1", "-extfile", join(leaf, "ext.cnf")]);
    const server = createTLSServer({ key: readFileSync(join(leaf, "key.pem")), cert: readFileSync(join(leaf, "cert.pem")) }, (socket) => { socket.end("hello\n"); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const script = `import socket, ssl, sys, json\nctx = ssl.create_default_context()\ntry:\n    with socket.create_connection(("127.0.0.1", ${port}), timeout=5) as raw:\n        with ctx.wrap_socket(raw, server_hostname="localhost") as tls:\n            print(json.dumps({"ok": tls.recv(16).decode()}))\nexcept ssl.SSLCertVerificationError:\n    print(json.dumps({"ok": False}))\n`;
    const root = runsDir(pluginsDir(dir));
    const run = (certificates?: Record<string, string>) => runScript({ python: PYTHON!, root, plugin: "reader", script, stdin: "{}", deadline: Date.now() + 20_000, maxStdout: 4096, signal: new AbortController().signal, ...(certificates ? { certificates } : {}) });
    try {
      const without = await run();
      const withFile = await run({ SSL_CERT_FILE: join(ca, "cert.pem") });
      const said = (outcome: Awaited<ReturnType<typeof runScript>>) => (outcome.ended === "exited" ? JSON.parse(new TextDecoder().decode(outcome.stdout)) : outcome);
      expect(said(without)).toEqual({ ok: false });
      expect(said(withFile)).toEqual({ ok: "hello\n" });
    } finally { server.close(); }
  });
});

describe.if(!!PYTHON)("a run bound to the call that authorized it (P5.9a fix round, H1 and minor A)", () => {
  /** Two runs holding both of the program's slots for `ms`, from polls of their own. */
  async function occupy(provider: NonNullable<ReturnType<PluginHost["inboxProviders"]>["get"] extends (k: string) => infer P ? P : never>, ms: number) {
    const busy = [1, 2].map(() => provider.poll({ ...SOURCE, sleep: ms / 1000 } as never, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [pinned("192.0.2.10")]));
    await Bun.sleep(150);
    return busy;
  }
  const slowAware = (seen: Seen) => reader(seen, (ctx, source) => {
    const sleep = (source as { sleep?: number }).sleep;
    const running = ctx.process!.run("reader", { stdin: sleep ? { sleep } : {}, destinations: [{ resource: "inbox" }], timeoutMs: sleep ? 5_000 : 1_500 });
    // A poll that leaves its run behind (`detach`): it settles at once, its run still waiting for a slot.
    if ((source as { detach?: boolean }).detach) { seen.timer = running.then(() => "ran", (error: Error) => error.message); return Promise.resolve(undefined); }
    return running;
  });

  test("a poll that settled while its run waited for a slot: the run never starts", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host, spawned } = setup([slowAware(seen)]);
    await start(host);
    const provider = host.inboxProviders().get("mbox")!;
    const busy = await occupy(provider, 800);
    await provider.poll({ ...SOURCE, detach: true } as never, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [pinned("192.0.2.10")]);
    expect(await seen.timer).toBe("its program reader was stopped before it started");
    await Promise.all(busy);
    expect(spawned).toHaveLength(2);
  });

  test("a poll core gave up (its signal aborted) while its run waited: the run never starts", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host, spawned } = setup([slowAware(seen)]);
    await start(host);
    const provider = host.inboxProviders().get("mbox")!;
    const busy = await occupy(provider, 800);
    const check = new AbortController();
    const waiting = provider.poll(SOURCE, undefined, "new", check.signal, "Mail", "scope", undefined, () => [pinned("192.0.2.10")]);
    await Bun.sleep(100);
    check.abort();
    await expect(waiting).rejects.toThrow("stopped before it started");
    await Promise.all(busy);
    expect(spawned).toHaveLength(2);
  });

  test("its inbox paused while its run waited for a slot: checked again before it starts, refused, never started", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host, spawned } = setup([slowAware(seen)]);
    await start(host);
    const provider = host.inboxProviders().get("mbox")!;
    const busy = await occupy(provider, 800);
    let paused = false;
    const waiting = provider.poll(SOURCE, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => (paused ? [] : [pinned("192.0.2.10")]));
    await Bun.sleep(100);
    paused = true;
    await expect(waiting).rejects.toThrow("not one to read now");
    await Promise.all(busy);
    expect(spawned).toHaveLength(2);
  });

  test("its deadline covers the run, not the wait for a slot: a third poll behind two slow ones still reads", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host, spawned } = setup([slowAware(seen)]);
    await start(host);
    const provider = host.inboxProviders().get("mbox")!;
    // Both slots held for 2 s; the third run's own deadline is 1.5 s.
    const busy = await occupy(provider, 2_000);
    await provider.poll(SOURCE, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [pinned("192.0.2.12")]);
    await Promise.all(busy);
    expect(spawned).toHaveLength(3);
    expect(text(seen.results.at(-1)).connect).toEqual([{ host: "mail.example.test", port: 993, address: "192.0.2.12", addresses: ["192.0.2.12"] }]);
  });

  test("a timer inside a live test reaches the test's draft", async () => {
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host } = setup([reader(seen, (ctx) => new Promise((resolve, reject) => ctx.timers.timeout(() => { ctx.process!.run("reader", { stdin: {}, destinations: [{ resource: "inbox" }] }).then(resolve, reject); }, 5)))]);
    await start(host);
    await host.inboxProviders().get("mbox")!.test!(SOURCE, new AbortController().signal, "Draft", undefined, [pinned("192.0.2.13")]);
    expect(text(seen.results[0]).connect).toEqual([{ host: "mail.example.test", port: 993, address: "192.0.2.13", addresses: ["192.0.2.13"] }]);
  });
});

describe.if(!!PYTHON)("python3 installed after Household started (P5.9a fix round, minor B)", () => {
  test("looked up again at each run while none is known: once found, the plugin works fully again, no restart, the path kept", async () => {
    let lookups = 0, installed = false;
    const seen: Seen = { contexts: [], results: [], errors: [] };
    const { host, spawned, processes } = setup([reader(seen, (ctx) => ctx.process!.run("reader", { stdin: {}, destinations: [{ resource: "inbox" }] }))], undefined, { findPython: () => { lookups++; return installed ? PYTHON! : undefined; } });
    await start(host);
    const view = () => host.list().find((each) => each.id === "reader")!;
    expect(view()).toMatchObject({ state: "degraded", reason: "python3 is not installed on this computer" });
    const poll = () => host.inboxProviders().get("mbox")!.poll(SOURCE, undefined, "new", new AbortController().signal, "Mail", "scope", undefined, () => [pinned("192.0.2.10")]);
    await expect(poll()).rejects.toThrow("python3 is not installed on this computer");
    expect(view().state).toBe("degraded");
    installed = true;
    await poll();
    expect(view().state).toBe("active");
    expect(view().reason).toBeUndefined();
    expect(processes.python).toBe(PYTHON!);
    const before = lookups;
    await poll();
    expect(lookups).toBe(before);
    expect(spawned).toHaveLength(2);
  });
});
