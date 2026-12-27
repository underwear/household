import { spyOn } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { bundledPlugins, LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import type { LegacyGrant } from "../../src/app/plugin-host";
import type { InboxSourceContribution, PluginContext, PluginTool, ProcessLedger } from "../../src/core/plugin";
import { waitFor } from "../helpers";
import { mailbox, mailCertificates, type MailboxOptions, type MailCertificates } from "../plugins/mail-servers";
import { telegramOrigins } from "../plugins/telegram-kit";
import { FIXTURE } from "./household-fixture";
import { bundledBut, fixturePlugin, QUEUED_THROUGH_ENDPOINT, stoppedOnFailure } from "./plugins-gate-fixture";
import { A, W1, p5Gate, type P5Gate } from "./plugins-gate-p5-fixture";

/*
 * The step-5 gate's seed for its hosts part (p5-design.md §9, P5.12c: `ctx.process` and plugin Mail), on P5.12a's
 * (plugins-gate-p5-fixture.ts: W1 with A, B and S, W2 with C, Scheduled tasks on the gate's clock). Added here:
 * - Inboxes on in W1 (its switch, as household.yaml has it), plugin Inboxes as Household ships it with its loop not
 *   ticking (a check runs when the owner presses "Check now": `check`), and every value core hands it seen by the row
 *   (`seen`, the step-5 `ctx.inbox` and `ctx.kv`);
 * - plugin Mail as Household ships it (manifest, module, its program's script from the registry's text import), its
 *   activation's ctx kept and each mailbox check passing through the row's `polling` first (inside the check's call);
 * - local fake IMAP and POP3 servers (test/plugins/mail-servers.ts) a row adds as W1's mailbox inboxes through the
 *   owner's API (`addMailbox`: classified at the save), resolved by the gate's own resolver (`answers`: a name the row
 *   sets, every other one public);
 * - fixture plugins with programs (`runner`), the registry giving them the grant `process` (`legacy`), a bot's tool
 *   `<id>_run` running one of their programs for the caller (a call, as `ctx.process` requires).
 */

/** The mailbox's password as the owner saves it: no value Household hands the inboxes' plugin, or writes to a log, has it. */
export const PASSWORD = "imap-gate-password-4417";

/** What a row sees of plugin Mail and plugin Inboxes as Household runs them. */
export interface HostHooks {
  /** Mail's last activation's ctx. */
  mail?: PluginContext;
  /** Run inside each mailbox check (poll or test) of Mail's, before its own read, in its call. */
  polling?: (ctx: PluginContext, source: Record<string, unknown>) => void | Promise<void>;
  /** Every value core handed plugin Inboxes through `ctx.inbox` and `ctx.kv` (arguments of its callbacks, answers). */
  seen: unknown[];
}

/** Plugin Mail as Household ships it (`since`, its scripts, its files), each check through `hooks.polling` first. */
export function hookedMail(hooks: HostHooks): BundledPlugin {
  const own = bundledPlugins().find((plugin) => (plugin.manifest as { household: { id: string } }).household.id === "mail")!;
  return {
    ...own,
    load: async () => {
      const module = await import("../../src/plugins/mail/daemon.ts");
      return {
        describe: module.describe,
        activate: (ctx: PluginContext) => {
          hooks.mail = ctx;
          const made = module.activate(ctx);
          const through = (source: unknown) => hooks.polling?.(ctx, source as Record<string, unknown>);
          return {
            ...made,
            inboxSources: made.inboxSources!.map((provider): InboxSourceContribution => ({
              ...provider,
              poll: async (source, ...rest) => { await through(source); return provider.poll(source, ...rest); },
              test: async (source, ...rest) => { await through(source); return provider.test!(source, ...rest); },
            })),
          };
        },
      };
    },
  };
}

/**
 * `ctx` with its `inbox` and `kv` seen by `spy` (as test/plugins/inbox-host-kit.ts sees them): every argument core hands
 * the plugin's callbacks and every answer it gives, as the plugin is given them.
 */
function spied(ctx: PluginContext, spy: (value: unknown) => void): PluginContext {
  const seen = <T>(value: T): T => {
    if (value && typeof (value as { then?: unknown }).then === "function") return (value as unknown as Promise<unknown>).then((resolved) => { spy(resolved); return resolved; }) as T;
    spy(value);
    return value;
  };
  const wrap = <O extends object>(target: O): O => Object.fromEntries(Object.entries(target).map(([name, member]) => [name, typeof member !== "function" ? member : (...args: unknown[]) => seen((member as (...a: unknown[]) => unknown).apply(target, args.map((arg) => (typeof arg === "function" ? (...inner: unknown[]) => { for (const each of inner) spy(each); return (arg as (...a: unknown[]) => unknown)(...inner); } : arg))))])) as O;
  return { ...ctx, ...(ctx.inbox ? { inbox: wrap(ctx.inbox) } : {}), ...(ctx.kv ? { kv: wrap(ctx.kv) } : {}) };
}

/** Plugin Inboxes as Household ships it, its loop never ticking by itself, what core hands it seen by `hooks.seen`. */
export function quietInboxes(hooks: HostHooks): BundledPlugin {
  const own = bundledPlugins().find((plugin) => (plugin.manifest as { household: { id: string } }).household.id === "inbox")!;
  return {
    ...own,
    load: async () => {
      const module = await import("../../src/plugins/inbox/daemon.ts");
      return {
        migrations: module.migrations,
        describe: module.describe,
        activate: (ctx: PluginContext) => module.activateWith(spied(ctx, (value) => hooks.seen.push(value)), { now: () => Date.now(), every: () => {} }),
      };
    },
  };
}

/** What a fixture plugin's run did, as its tool answers it. */
export interface Ran { code: number; stdout: string }
/** A fixture plugin with programs, as a row sees it: each activation's ctx, in order. */
export interface Runner { id: string; contexts: PluginContext[]; plugin: BundledPlugin }

/**
 * A bundled fixture plugin `id` with programs (`programs`: id → its script's text, each `concurrency[id]` at once), the
 * grant `process` (the gate's `legacy` gives it), and a bot's tool `<id>_run` ({ program, stdin, timeoutMs, maxStdout,
 * destinations }): one run for the caller, its exit code and output (UTF-8), or the refusal's words. `activating` runs
 * inside its activate.
 */
export function runner(id: string, programs: Record<string, string>, options: { concurrency?: Record<string, number>; activating?: (ctx: PluginContext) => void; manifest?: Record<string, unknown> } = {}): Runner {
  const contexts: PluginContext[] = [];
  const tool = (ctx: PluginContext): PluginTool => ({
    name: `${id}_run`, description: "Runs one of the fixture's programs.", inputSchema: { type: "object", additionalProperties: true },
    call: async (_caller, args) => {
      const result = await ctx.process!.run(String(args.program), {
        stdin: args.stdin ?? null,
        ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs as number }),
        ...(args.maxStdout === undefined ? {} : { maxStdout: args.maxStdout as number }),
        ...(args.destinations === undefined ? {} : { destinations: args.destinations as { resource: string }[] }),
      });
      return JSON.stringify({ code: result.code, stdout: new TextDecoder().decode(result.stdout) });
    },
  });
  const module = {
    activate: (ctx: PluginContext) => {
      contexts.push(ctx);
      options.activating?.(ctx);
      return { tools: { tools: () => [tool(ctx)] } };
    },
  };
  const processes = Object.keys(programs).map((program) => ({ id: program, run: "python3", script: `./${program}.py`, ...(options.concurrency?.[program] ? { concurrency: options.concurrency[program] } : {}) }));
  const plugin: BundledPlugin = {
    ...fixturePlugin(id, module, { grants: ["process", "bot-tools"], processes, ...options.manifest }),
    scripts: Object.fromEntries(Object.entries(programs).map(([program, text]) => [program, async () => ({ default: text })])),
  };
  return { id, contexts, plugin };
}

/** A program as Household started it. */
export interface Spawned { argv: string[]; env: Record<string, string>; stdin: Promise<string> }

/** What a start of the hosts gate takes: its runners, another bundled list, the registry's grants, the plugins' options. */
export interface HostsStart { runners?: Runner[]; bundled?: BundledPlugin[]; legacy?: Record<string, LegacyGrant>; plugins?: { python?: string; findPython?: () => string | undefined; processCap?: number; certificates?: { SSL_CERT_FILE?: string; SSL_CERT_DIR?: string } } }

/** The certificates of the gate's mail servers, made once for the file. */
let made: Promise<MailCertificates> | undefined;
const certificates = () => (made ??= mailCertificates());

/**
 * The step-5 gate's seed for its hosts part (above), its daemon stopped: `start()` starts it with Mail, Inboxes and the
 * row's runners, and ends the turn the step-3 seed queued for A (`p5Started`).
 */
export async function hostsGate() {
  const g = await p5Gate();
  const doc = parseDocument(readFileSync(g.paths.configFile, "utf8"));
  doc.setIn(["houses", W1, "features", "inboxes"], true);
  writeFileSync(g.paths.configFile, doc.toString());
  const hooks: HostHooks = { seen: [] };
  /** How the gate's resolver answers a name a row set; every other name a public address. */
  const answers = new Map<string, string[]>();
  const lookups: string[] = [];
  const resolve = async (host: string) => { lookups.push(host); return answers.get(host) ?? ["93.184.215.14"]; };
  const closers: (() => Promise<void>)[] = [];
  // Every program Household starts (`python3 -I -X utf8 <run>/script.py`), as it starts it: argv, environment, stdin.
  const spawns: Spawned[] = [];
  const spawn = Bun.spawn;
  const spy = spyOn(Bun, "spawn").mockImplementation(((command: string[], options: { env?: Record<string, string>; stdin?: unknown }) => {
    if (Array.isArray(command) && command[1] === "-I" && command.at(-1)?.endsWith("/script.py")) {
      spawns.push({ argv: [...command], env: { ...options.env }, stdin: options.stdin instanceof Blob ? options.stdin.text() : Promise.resolve("") });
    }
    return (spawn as (command: string[], options: unknown) => ReturnType<typeof Bun.spawn>)(command, options);
  }) as unknown as typeof Bun.spawn);
  closers.push(async () => { spy.mockRestore(); });
  const startP5 = g.start;
  const hosts = Object.assign(g, {
    hooks, answers, lookups, spawns,
    /** What each program Household started was told to connect to (its stdin's `household.connect`), in order. */
    connects: async () => Promise.all(spawns.map(async (each) => (JSON.parse(await each.stdin) as { household: { connect: unknown[] } }).household.connect)),
    /**
     * Starts the daemon with Mail and Inboxes hooked, `runners` beside them (the registry giving each the grant
     * `process`), the gate's resolver; and `extra`'s plugins' options (python3, the host's cap).
     */
    start: async (extra: HostsStart = {}) => {
      const runners = extra.runners ?? [];
      const legacy = { ...LEGACY_GRANTS, ...Object.fromEntries(runners.map((each) => [each.id, { grants: ["process" as const] }])), ...extra.legacy };
      const bundled = extra.bundled ?? [...bundledBut("cron", "inbox", "mail"), g.cron(), quietInboxes(hooks), hookedMail(hooks), ...runners.map((each) => each.plugin)];
      return startP5({ outbound: { origins: telegramOrigins("http://127.0.0.1:1"), resolve }, plugins: { bundled, legacy, ...extra.plugins } });
    },
    /** `start`, then the turn the step-3 seed queued for A ended (A idle for what a row delivers). */
    started: async (extra: HostsStart = {}) => {
      const daemon = await hosts.start(extra);
      return await stoppedOnFailure(daemon, () => g.finishAll(A, [QUEUED_THROUGH_ENDPOINT]));
    },
    /** A fake mailbox server (test/plugins/mail-servers.ts), closed after the row (`close`). */
    mailServer: async (kind: "imap" | "pop3" = "imap", options: MailboxOptions = {}) => {
      const server = await mailbox(await certificates(), kind, "tls", options);
      closers.push(server.close);
      return server;
    },
    /** Closes every mail server the row made. */
    close: async () => { for (const close of closers.splice(0)) await close(); },
    /**
     * The owner adds W1's mailbox inbox `name` for `server` through the API (classified at the save): A subscribed, the
     * latest mail taken at its first check, `host` the server's name (127.0.0.1 unless given), the gate's password.
     */
    addMailbox: async (name: string, server: { source: Record<string, unknown> }, options: { host?: string; port?: number; initial?: "new" | "latest" } = {}) => {
      const source = { ...server.source, password: PASSWORD, username: "me@example.com", ...(options.host ? { host: options.host } : {}), ...(options.port ? { port: options.port } : {}) };
      return (await g.api("POST", `/api/houses/${W1}/inboxes`, { name, title: `Mailbox ${name}`, channel: FIXTURE.chat, pets: [A], intervalSeconds: 3600, initial: options.initial ?? "latest", source }))!;
    },
    /** The owner's "Check now" of W1's inbox `name`: the API's status and answer. */
    check: async (name: string) => (await g.api("POST", `/api/houses/${W1}/inboxes/${name}/poll`))!,
    /** W1's inbox `name` as the owner's API lists it. */
    inbox: async (name: string) => (((await g.api("GET", `/api/houses/${W1}/inboxes`))!.body as { inbox: { name: string }; status: { error?: string; unavailable?: string; off?: string } }[]).find((each) => each.inbox.name === name)),
    /** Plugin `id`'s programs' ledger, as the owner's API lists it. */
    ledger: async (id = "mail") => (((await g.api("GET", "/api/plugins"))!.body as { plugins: { id: string; processes?: ProcessLedger }[] }).plugins).find((each) => each.id === id)?.processes,
    /** A tool call of `runner`'s `<id>_run` as A: its exit code and output, or `{ error }`. */
    run: (id: string, args: Record<string, unknown>, pet = A) => g.callAs(W1, pet, `${id}_run`, args) as Promise<Ran | { error: string }>,
    /** Waits until A has been given `words` (an inbox event typed into its VM). */
    delivered: (words: string) => waitFor(() => g.given(words) > 0, 20_000),
  });
  return hosts;
}
export type HostsGate = Awaited<ReturnType<typeof hostsGate>>;
export type { P5Gate };
