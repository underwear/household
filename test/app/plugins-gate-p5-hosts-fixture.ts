import { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import { closeSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { pluginsDir, type LegacyGrant } from "../../src/app/plugin-host";
import { PluginProcesses, Slots } from "../../src/app/plugin-processes";
import { bundledPlugins, LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import type { AgentEvent } from "../../src/core/agent-events";
import type { InboxSourceContribution, PluginContext, PluginTool, ProcessLedger } from "../../src/core/plugin";
import { houseInboxSchema, type HouseInbox } from "../../src/core/house-inboxes";
import { runsDir } from "../../src/infra/plugin-process";
import { SHARED_TMP, waitFor } from "../helpers";
import { mailbox, mailCertificates, type MailboxOptions, type MailCertificates } from "../plugins/mail-servers";
import { telegramOrigins } from "../plugins/telegram-kit";
import { FAKE_HARNESS, FIXTURE, fakeHarness, fixtureDatabase, householdFixture } from "./household-fixture";
import { bundledBut, fixturePlugin, QUEUED_THROUGH_ENDPOINT, stoppedOnFailure } from "./plugins-gate-fixture";
import { A, W1, p5Gate, type P5Gate } from "./plugins-gate-p5-fixture";

/*
 * The step-5 gate's seed for its hosts part (p5-design.md §9, P5.12c: `ctx.process` and plugin Mail), on P5.12a's
 * (plugins-gate-p5-fixture.ts: W1 with A, B and S, W2 with C, Scheduled tasks on the gate's clock). Added here:
 * - Inboxes on in W1 (its switch, as household.yaml has it), plugin Inboxes as Household ships it on the gate's inbox
 *   clock (`skew`): its loop's callback kept and run when a row says (`tick`: due checks, as its timer would run them),
 *   and the owner's "Check now" (`check`); every value core hands it, every error it is given, seen by the row;
 * - plugin Mail as Household ships it (manifest, module, its program's script from the registry's text import), its
 *   activation's ctx kept and each mailbox check passing through the row's `polling` first (inside the check's call);
 * - local fake IMAP and POP3 servers (test/plugins/mail-servers.ts) a row adds as W1's mailbox inboxes through the
 *   owner's API (`addMailbox`: classified at the save); the gate's resolver refuses every name a row did not answer
 *   (`answers`), so nothing is ever dialed on the network;
 * - fixture plugins with programs (`runner`), the registry giving them the grant `process` (`legacy`), a bot's tool
 *   `<id>_run` running one of their programs for the caller (a call, as `ctx.process` requires);
 * - what a row observes of the programs: each one Household starts (`spawns`: its argv, environment, stdin and child,
 *   recognised by its run folder; any left running is killed after the row; `blockSpawns` refuses them all), and each
 *   wait for a slot (`slots`: a pass-through spy on `Slots.take`, keyed by its pool).
 *
 * `mailUpgradeGate` is a gate of its own: the database v0.25.1's daemon left with one IMAP and one POP3 mailbox read by
 * its own (core's) reader, for the mailbox adoption and downgrade rows.
 */

/** The mailbox's password as the owner saves it: no value Household hands the inboxes' plugin, or writes to a log, has it. */
export const PASSWORD = "imap-gate-password-4417";
/** The mailbox's user as the owner saves it (never marked, so a log or a value that held it would show it). */
export const USERNAME = "gate-user-7731@example.com";

/** A program as Household started it: its argv, environment and stdin, and the child (its exit observed). */
export interface Spawned { argv: string[]; env: Record<string, string>; stdin: Promise<string>; child?: ReturnType<typeof Bun.spawn> }
/** One wait for a slot: its pool (`host`, or `<plugin>/<program>`), its size, and how it ended. */
export interface SlotWait { pool: string; size: number; deadline: number; at: number; settled?: { at: number; granted: boolean } }

/** What a row sees of plugin Mail and plugin Inboxes as Household runs them. */
export interface HostHooks {
  /** Mail's last activation's ctx. */
  mail?: PluginContext;
  /** Run inside each mailbox check (poll or test) of Mail's, before its own read, in its call. */
  polling?: (ctx: PluginContext, source: Record<string, unknown>) => void | Promise<void>;
  /** What Mail's providers were asked (kind, the source's host and port, the cursor), in order. */
  mailCalls: { kind: string; host: unknown; port: unknown; cursor: string | undefined }[];
  /** Every value core handed plugin Inboxes through `ctx.inbox` and `ctx.kv` (arguments of its callbacks, answers). */
  seen: unknown[];
  /** Every error a call across that boundary threw or rejected with (its words), in order. */
  errors: string[];
  /** Inboxes' last activation: its ctx and its loop's callback. */
  inboxes?: { ctx: PluginContext; tick?: () => void };
  /** The checks of Inboxes under way. */
  checks: Set<Promise<unknown>>;
  /** The gate's inbox clock: ms added to the wall clock for Inboxes' loop. */
  skew: number;
}

const newHooks = (): HostHooks => ({ mailCalls: [], seen: [], errors: [], checks: new Set(), skew: 0 });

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
          const through = (kind: string, source: unknown, cursor?: string) => {
            const fields = source as Record<string, unknown>;
            hooks.mailCalls.push({ kind, host: fields.host, port: fields.port, cursor });
            return hooks.polling?.(ctx, fields);
          };
          return {
            ...made,
            inboxSources: made.inboxSources!.map((provider): InboxSourceContribution => ({
              ...provider,
              poll: async (source, cursor, ...rest) => { await through(provider.kind, source, cursor); return provider.poll(source, cursor, ...rest); },
              test: async (source, ...rest) => { await through(provider.kind, source); return provider.test!(source, ...rest); },
            })),
          };
        },
      };
    },
  };
}

/**
 * `ctx` with its `inbox` and `kv` seen by the hooks: every argument core hands the plugin's callbacks, every answer it
 * gives, and every error it throws or rejects with; its checks under way kept.
 */
function spied(ctx: PluginContext, hooks: HostHooks): PluginContext {
  const spy = (value: unknown) => { hooks.seen.push(value); };
  const failed = (error: unknown) => { hooks.errors.push(error instanceof Error ? error.message : String(error)); };
  const seen = <T>(value: T): T => {
    if (value && typeof (value as { then?: unknown }).then === "function") {
      return (value as unknown as Promise<unknown>).then((resolved) => { spy(resolved); return resolved; }, (error: unknown) => { failed(error); throw error; }) as T;
    }
    spy(value);
    return value;
  };
  const wrap = <O extends object>(target: O): O => Object.fromEntries(Object.entries(target).map(([name, member]) => [name, typeof member !== "function" ? member : (...args: unknown[]) => {
    let answer: unknown;
    try {
      answer = (member as (...a: unknown[]) => unknown).apply(target, args.map((arg) => (typeof arg === "function" ? (...inner: unknown[]) => { for (const each of inner) spy(each); return (arg as (...a: unknown[]) => unknown)(...inner); } : arg)));
    } catch (error) { failed(error); throw error; }
    const out = seen(answer);
    if (name === "check" && out instanceof Promise) {
      const running = out.then(() => undefined, () => undefined);
      hooks.checks.add(running);
      void running.then(() => hooks.checks.delete(running));
    }
    return out;
  }])) as O;
  return { ...ctx, ...(ctx.inbox ? { inbox: wrap(ctx.inbox) } : {}), ...(ctx.kv ? { kv: wrap(ctx.kv) } : {}) };
}

/** Plugin Inboxes as Household ships it, on the gate's inbox clock, its loop's callback kept for `tick`, seen by the hooks. */
export function quietInboxes(hooks: HostHooks): BundledPlugin {
  const own = bundledPlugins().find((plugin) => (plugin.manifest as { household: { id: string } }).household.id === "inbox")!;
  return {
    ...own,
    load: async () => {
      const module = await import("../../src/plugins/inbox/daemon.ts");
      return {
        migrations: module.migrations,
        describe: module.describe,
        activate: (ctx: PluginContext) => {
          const activation: NonNullable<HostHooks["inboxes"]> = { ctx };
          hooks.inboxes = activation;
          return module.activateWith(spied(ctx, hooks), { now: () => Date.now() + hooks.skew, every: (tick) => { activation.tick = tick; } });
        },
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

/** What a start of the hosts gate takes: its runners, another bundled list, the registry's grants, the plugins' options. */
export interface HostsStart { runners?: Runner[]; bundled?: BundledPlugin[]; legacy?: Record<string, LegacyGrant>; plugins?: { python?: string; findPython?: () => string | undefined; processCap?: number; certificates?: { SSL_CERT_FILE?: string; SSL_CERT_DIR?: string } } }

/** The certificates of the gate's mail servers, made once for the file. */
let made: Promise<MailCertificates> | undefined;
export const gateCertificates = () => (made ??= mailCertificates());

/**
 * What a row observes of every program Household starts and every wait for a slot, from now until `restore`: the
 * programs are those whose argv names a script under `runRoot` (either form of `Bun.spawn`); `block` refuses to start
 * them (a refusal-only row: nothing may dial a stale answer). `reap` kills any still running.
 */
export function observePrograms(runRoot: string) {
  const spawns: Spawned[] = [];
  const control = { block: false, blocked: 0 };
  const spawn = Bun.spawn;
  type SpawnOptions = { cmd?: string[]; env?: Record<string, string>; stdin?: unknown };
  const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((first: string[] | SpawnOptions, second?: SpawnOptions) => {
    const command = Array.isArray(first) ? first : first.cmd ?? [];
    const options = (Array.isArray(first) ? second : first) ?? {};
    const program = command.some((arg) => typeof arg === "string" && arg.startsWith(`${runRoot}/`) && arg.endsWith("/script.py"));
    if (program && control.block) { control.blocked++; throw new Error("the gate refuses to start a program in this row"); }
    const child = (spawn as (...args: unknown[]) => ReturnType<typeof Bun.spawn>)(...(second === undefined ? [first] : [first, second]));
    if (program) spawns.push({ argv: [...command], env: { ...options.env }, stdin: options.stdin instanceof Blob ? options.stdin.text() : Promise.resolve(""), child });
    return child;
  }) as unknown as typeof Bun.spawn);
  // Each wait for a slot, by its pool: the host-wide one, or a program's (its key in the instance that runs it).
  const waits: SlotWait[] = [];
  const instances = new Set<PluginProcesses>();
  const poolOf = (slots: Slots): string => {
    for (const instance of instances) {
      const inner = instance as unknown as { host: Slots; programs: Map<string, Slots> };
      if (inner.host === slots) return "host";
      for (const [key, each] of inner.programs) if (each === slots) return key.replace("\0", "/");
    }
    return "unknown";
  };
  const run = PluginProcesses.prototype.run;
  const runSpy = spyOn(PluginProcesses.prototype, "run").mockImplementation(function (this: PluginProcesses, call) { instances.add(this); return run.call(this, call); });
  const take = Slots.prototype.take;
  const takeSpy = spyOn(Slots.prototype, "take").mockImplementation(function (this: Slots, deadline: number, signal: AbortSignal) {
    const wait: SlotWait = { pool: poolOf(this), size: this.size, deadline, at: Date.now() };
    waits.push(wait);
    const taken = take.call(this, deadline, signal);
    void taken.then((freer) => { wait.settled = { at: Date.now(), granted: freer !== undefined }; });
    return taken;
  });
  return {
    spawns, control, waits,
    /** Every pool seen, how many of its slots are taken now and how many waits it has. */
    pools: () => {
      const out: Record<string, { used: number; waiting: number }> = {};
      for (const instance of instances) {
        const inner = instance as unknown as { host: Slots; programs: Map<string, Slots> };
        for (const [key, slots] of [["host", inner.host] as const, ...[...inner.programs].map(([name, each]) => [name.replace("\0", "/"), each] as const)]) {
          const state = slots as unknown as { used: number; waiting: unknown[] };
          out[key] = { used: state.used, waiting: state.waiting.length };
        }
      }
      return out;
    },
    /** Kills every program still running (a row that failed leaves none behind). */
    reap: () => { for (const each of spawns) if (each.child && each.child.exitCode === null && each.child.signalCode === null) each.child.kill("SIGKILL"); },
    restore: () => { spawnSpy.mockRestore(); runSpy.mockRestore(); takeSpy.mockRestore(); },
  };
}

/** The gate's resolver: `answers` for the names a row set, a refusal (as an unknown name's) for any other. */
function gateResolver() {
  const answers = new Map<string, string[]>();
  const lookups: { host: string; answer: string[] | "refused" }[] = [];
  const resolve = async (host: string) => {
    const answer = answers.get(host);
    lookups.push({ host, answer: answer ? [...answer] : "refused" });
    if (!answer) throw new Error(`queryA ENOTFOUND ${host}`);
    return answer;
  };
  return { answers, lookups, resolve };
}

/** Runs `closers`, every one whatever the others do; the failures together. */
async function drain(closers: (() => unknown)[]) {
  const failures: unknown[] = [];
  for (const close of closers.splice(0).reverse()) { try { await close(); } catch (error) { failures.push(error); } }
  if (failures.length) throw new AggregateError(failures, "the gate's servers or spies could not all be closed");
}

/** Helpers over a running daemon's state, its owner's API and its inboxes, for both gates. */
function inboxReads(g: { api: P5Gate["api"]; paths: P5Gate["paths"] }, database: string, hooks: HostHooks) {
  const query = <T>(sql: string, ...params: unknown[]): T[] => {
    const db = new Database(database, { readonly: true });
    try { return db.query(sql).all(...(params as never[])) as T[]; } finally { db.close(); }
  };
  return {
    /** The owner's "Check now" of W1's inbox `name`: the API's status and answer. */
    check: async (name: string) => (await g.api("POST", `/api/houses/${W1}/inboxes/${name}/poll`))!,
    /** W1's inbox `name` as the owner's API lists it. */
    inbox: async (name: string) => (((await g.api("GET", `/api/houses/${W1}/inboxes`))!.body as { inbox: { name: string }; status: { error?: string; unavailable?: string; off?: string; failures?: number; incident?: string; problemSince?: string }; destination?: Record<string, unknown> }[]).find((each) => each.inbox.name === name)),
    /** Plugin `id`'s programs' ledger, as the owner's API lists it. */
    ledger: async (id = "mail") => (((await g.api("GET", "/api/plugins"))!.body as { plugins: { id: string; processes?: ProcessLedger }[] }).plugins).find((each) => each.id === id)?.processes,
    /** The plugin's state as the API lists it (and why, when not working fully). */
    stateOf: async (id: string) => {
      const plugin = (((await g.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins).find((each) => each.id === id);
      return plugin?.reason ? `${plugin.state}: ${plugin.reason}` : plugin?.state;
    },
    /** The raw polling state Household keeps for W1's inbox `name` (`house.inboxes.v1.*`), as text. */
    rawState: (name: string) => query<{ value: string }>("SELECT value FROM state WHERE key = ?", `house.inboxes.v1.${W1}/${name}`)[0]?.value,
    /** That state, read. */
    inboxState: (name: string) => {
      const raw = query<{ value: string }>("SELECT value FROM state WHERE key = ?", `house.inboxes.v1.${W1}/${name}`)[0]?.value;
      return raw === undefined ? undefined : JSON.parse(raw) as { fingerprint: string; cursor?: string; failures: number; incident?: string; problemSince?: string; error?: string; seen: string[]; pending: unknown[]; lastSuccess?: string };
    },
    /** The journal's rows of W1: each event's inbox, title, text and audience. */
    journal: () => query<{ inbox: string; title: string; text: string; pets: string | null }>("SELECT e.inbox AS inbox, e.title AS title, e.text AS text, (SELECT group_concat(pet) FROM inbox_event_pets p WHERE p.event = e.id) AS pets FROM inbox_events e WHERE e.house = ? ORDER BY e.id", W1),
    /** The journal's search (its FTS index): the titles of the events matching `words`. */
    search: (words: string) => query<{ title: string }>("SELECT e.title AS title FROM inbox_event_search s JOIN inbox_events e ON e.id = s.rowid WHERE inbox_event_search MATCH ? ORDER BY e.id", words).map((row) => row.title),
    /** The inbox events queued for bots (messages of origin `inbox`): each one's bot and ref. */
    inboxMessages: () => query<{ pet: string; ref: string; status: string }>("SELECT pet, ref, status FROM messages WHERE origin = 'inbox' AND house = ? ORDER BY id", W1),
    /**
     * One run of Inboxes' loop as its timer would run it (its own `ctx.timers`), the inbox clock moved on by `ms` first;
     * resolves once every check it started has ended.
     */
    inboxTick: async (ms = 0) => {
      hooks.skew += ms;
      const activation = hooks.inboxes;
      if (!activation?.tick) throw new Error("Inboxes' loop has not been registered");
      const tick = activation.tick;
      await new Promise<void>((resolve, reject) => {
        try { activation.ctx.timers.timeout(() => { try { tick(); resolve(); } catch (error) { reject(error); } }, 0); } catch (error) { reject(error); }
      });
      while (hooks.checks.size) await Promise.allSettled([...hooks.checks]);
    },
    query,
  };
}

/**
 * The step-5 gate's seed for its hosts part (above), its daemon stopped: `start()` starts it with Mail, Inboxes and the
 * row's runners; `started()` also ends the turn the step-3 seed queued for A.
 */
export async function hostsGate() {
  const g = await p5Gate();
  const doc = parseDocument(readFileSync(g.paths.configFile, "utf8"));
  doc.setIn(["houses", W1, "features", "inboxes"], true);
  writeFileSync(g.paths.configFile, doc.toString());
  const hooks = newHooks();
  const { answers, lookups, resolve } = gateResolver();
  const closers: (() => unknown)[] = [];
  const observed = observePrograms(runsDir(pluginsDir(g.paths.stateDir)));
  closers.push(observed.restore, observed.reap);
  const startP5 = g.start;
  const reads = inboxReads(g, g.database, hooks);
  const answeredUpTo = { count: 0 };
  const hosts = Object.assign(g, reads, {
    hooks, answers, lookups, observed, spawns: observed.spawns,
    /** What each program Household started was told to connect to (its stdin's `household.connect`), in order. */
    connects: async () => Promise.all(observed.spawns.map(async (each) => (JSON.parse(await each.stdin) as { household: { connect: unknown[] } }).household.connect)),
    /** What each program Household started was given as its input (its stdin's `input`), in order. */
    inputs: async () => Promise.all(observed.spawns.map(async (each) => (JSON.parse(await each.stdin) as { input: unknown }).input)),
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
      await stoppedOnFailure(daemon, () => g.finishAll(A, [QUEUED_THROUGH_ENDPOINT]));
      answeredUpTo.count = g.deliveredSince(0).length;
      return daemon;
    },
    /**
     * A takes each turn typed into its VM since and ends it, as they come (one delivery may carry several events, and the
     * next waits for its turn's end), until each of `words` has been typed; resolves once they all have.
     */
    answered: async (words: readonly string[], ms = 30_000) => {
      for (const deadline = Date.now() + ms; ;) {
        const all = g.deliveredSince(0);
        for (let index = answeredUpTo.count; index < all.length; index++) {
          await g.eventsAs(W1, A, [{ kind: "prompt-accepted", text: all[index]!, turn: `hosts-${index}` }]);
          await g.eventsAs(W1, A, [{ kind: "turn-finished", text: "Done.", turn: `hosts-${index}` }]);
          answeredUpTo.count = index + 1;
        }
        if (words.every((word) => all.some((text) => text.includes(word)))) return;
        if (Date.now() > deadline) throw new Error(`A was never given ${words.filter((word) => !all.some((text) => text.includes(word))).join(", ")}`);
        await Bun.sleep(25);
      }
    },
    /** A fake mailbox server (test/plugins/mail-servers.ts), closed after the row (registered as it is made). */
    mailServer: async (kind: "imap" | "pop3" = "imap", options: MailboxOptions = {}) => mailbox(await gateCertificates(), kind, "tls", { ...options, dispose: (close) => closers.push(close) }),
    /** Closes every mail server the row made, restores the spies and kills any program left running. */
    close: () => drain(closers),
    /**
     * The owner adds W1's mailbox inbox `name` for `server` through the API (classified at the save): A subscribed, the
     * latest mail taken at its first check (unless `initial`), `host` the server's name (127.0.0.1 unless given), the
     * gate's user and password.
     */
    addMailbox: async (name: string, server: { source: Record<string, unknown> }, options: { host?: string; port?: number; initial?: "new" | "latest"; password?: string } = {}) => {
      const source = { ...server.source, password: options.password ?? PASSWORD, username: USERNAME, ...(options.host ? { host: options.host } : {}), ...(options.port ? { port: options.port } : {}) };
      return (await g.api("POST", `/api/houses/${W1}/inboxes`, { name, title: `Mailbox ${name}`, channel: FIXTURE.chat, pets: [A], intervalSeconds: 3600, initial: options.initial ?? "latest", source }))!;
    },
    /** A tool call of `runner`'s `<id>_run` as A: its exit code and output, or `{ error }`. */
    run: (id: string, args: Record<string, unknown>, pet = A) => g.callAs(W1, pet, `${id}_run`, args) as Promise<Ran | { error: string }>,
    /** Waits until A has been given `words` (an inbox event typed into its VM). */
    delivered: (words: string) => waitFor(() => g.given(words) > 0, 20_000),
  });
  return hosts;
}
export type HostsGate = Awaited<ReturnType<typeof hostsGate>>;

/** The database v0.25.1's own daemon left (test/fixtures/mail-upgrade/v0.25.1-gate.db; its generator in the P5.12c handoff). */
export const V0251_SEED = new URL("../fixtures/mail-upgrade/v0.25.1-gate.db", import.meta.url).pathname;
/** The ports its mailboxes were read on: part of their identity, so the gate's servers listen on them again. */
export const V0251_PORTS = { imap: 14993, pop3: 14995 } as const;
/** Its user and password (the mailboxes' as v0.25.1's owner saved them). */
export const V0251_LOGIN = { username: "gate@example.com", password: "gate-mail-password-0251" } as const;
/** The mail each of its mailboxes held and v0.25.1 read (its subject). */
export const V0251_OLD = { imap: "Old IMAP mail", pop3: "Old POP3 mail" } as const;

/**
 * The lock a gate run holds while it listens on the seed's ports (`portsLock`): in the temp dir every run shares, never
 * its own tree's, so concurrent runs on one machine wait for each other.
 */
export const PORTS_LOCK = join(SHARED_TMP, "household-gate-mail-ports.lock");

/** Whether process `pid` is alive (one of another user's counts: it is not ours to signal). */
const living = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as { code?: string }).code === "EPERM"; } };

/**
 * Takes `PORTS_LOCK` (made exclusively, this process's pid in it), waiting up to `ms` for another run to let it go; one
 * whose process is gone is taken over. Resolves to its release.
 */
async function portsLock(ms = 120_000): Promise<() => void> {
  for (const deadline = Date.now() + ms; ;) {
    try {
      const fd = openSync(PORTS_LOCK, "wx");
      try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
      return () => { try { if (readFileSync(PORTS_LOCK, "utf8") === String(process.pid)) rmSync(PORTS_LOCK, { force: true }); } catch { /* gone already */ } };
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
    }
    let holder = 0;
    try { holder = Number(readFileSync(PORTS_LOCK, "utf8")); } catch { holder = 0; }
    if (holder > 0 && !living(holder)) { rmSync(PORTS_LOCK, { force: true }); continue; }
    if (Date.now() > deadline) throw new Error(`another gate run (pid ${holder || "unknown"}) held ${PORTS_LOCK} for more than ${ms / 1000} s`);
    await Bun.sleep(100);
  }
}

/** The catch-up digests in what was typed (each `inbox_catchup` line of a delivery), read. */
export function digestsIn(sends: readonly string[]) {
  return sends.flatMap((text) => text.split("\n").filter((line) => line.startsWith('> {"kind":"inbox_catchup"')).map((line) => JSON.parse(line.slice(2)) as { count: number; inboxes: { inbox: string; count: number; examples: { title: string }[] }[] }));
}

/**
 * A daemon fixture over the database v0.25.1's own daemon left (`V0251_SEED`, copied: this version's first open migrates
 * the copy): W1 with sibling (A), Inboxes on; inbox `mailbox` (IMAP) and `popbox` (POP3) at 127.0.0.1 on their old
 * ports, A subscribed, read once by v0.25.1's core reader (their states, cursors and journal rows as it kept them, each
 * old mail queued for A), their destinations' records gone (classified again at the start, as an upgrade adopts them).
 * The mail servers hold the old mail again; plugin Mail and plugin Inboxes as for the hosts gate. Nothing started.
 */
export async function mailUpgradeGate(dispose: (close: () => unknown) => void) {
  const f = await householdFixture({ database: V0251_SEED });
  const hooks = newHooks();
  const { answers, lookups, resolve } = gateResolver();
  const observed = observePrograms(runsDir(pluginsDir(f.paths.stateDir)));
  dispose(observed.restore);
  dispose(observed.reap);
  const certificates = await gateCertificates();
  // The seed's ports are part of its mailboxes' identity: one gate run at a time on this computer holds them (several
  // CI runners share one Mac), the lock let go after the row.
  dispose(await portsLock());
  const listen = async (kind: "imap" | "pop3") => {
    try { return await mailbox(certificates, kind, "tls", { port: V0251_PORTS[kind], dispose }); } catch (error) {
      if ((error as { code?: string }).code !== "EADDRINUSE") throw error;
      throw new Error(`port ${V0251_PORTS[kind]} is taken by a program that is not a gate run (this run holds the gate's lock ${PORTS_LOCK}): free it to run the mailbox adoption row`);
    }
  };
  const servers = { imap: await listen("imap"), pop3: await listen("pop3") };
  servers.imap.messages[0] = `Subject: ${V0251_OLD.imap}\r\nFrom: before@example.com\r\n\r\nold imap`;
  servers.pop3.messages[0] = `Subject: ${V0251_OLD.pop3}\r\nFrom: before@example.com\r\n\r\nold pop3`;
  const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
  doc.setIn(["houses", FIXTURE.house, "features", "inboxes"], true);
  writeFileSync(f.paths.configFile, doc.toString());
  const inboxOf = (name: string, server: typeof servers.imap): HouseInbox => houseInboxSchema.parse({ name, title: name === "mailbox" ? "Gate IMAP" : "Gate POP3", channel: FIXTURE.chat, pets: [FIXTURE.bot], intervalSeconds: 3600, initial: "latest", source: { ...server.source, ...V0251_LOGIN } });
  // As v0.25.1's owner wrote them (household.yaml carries over an upgrade).
  await f.config.putInbox(FIXTURE.house, inboxOf("mailbox", servers.imap), true);
  await f.config.putInbox(FIXTURE.house, inboxOf("popbox", servers.pop3), true);
  f.runtime.output = () => "READY";
  f.agents.set(FAKE_HARNESS, { ...fakeHarness(), translate: (payload) => (payload as { events?: AgentEvent[] }).events ?? [], isIdle: async () => true });
  const vm = `household.${FIXTURE.house}.${FIXTURE.bot}`;
  // What reached A's agent: a `fake-send` into its VM that went through (the runtime records every attempt, one into a VM
  // not made yet included, which the mailbox then retries).
  const sent: string[] = [];
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, ...rest) => {
    const result = await exec(container, command, ...rest);
    if (result.ok && container === vm && command[0] === "fake-send") sent.push(command[1]!);
    return result;
  };
  const typed = () => [...sent];
  const finished = { count: 0 };
  const events = async (list: unknown[]) => {
    const secret = readFileSync(`${f.paths.gatewaySecretsDir}/household-agent-api`, "utf8");
    const token = f.gateway.policy.tokens.find((entry) => entry.house === FIXTURE.house && entry.pet === FIXTURE.bot)!;
    const headers = { "x-household-secret": secret, "x-household-house": FIXTURE.house, "x-household-pet": FIXTURE.bot, ...(token.placement === undefined ? {} : { "x-household-placement": token.placement }), "x-household-generation": token.sha256, "content-type": "application/json" };
    const answer = await fetch(`${f.gateway.policy.agentApi}/events`, { method: "POST", headers, body: JSON.stringify({ events: list }) });
    if (!answer.ok) throw new Error(`events answered ${answer.status}`);
  };
  const reads = inboxReads(f, fixtureDatabase(f.paths.stateDir), hooks);
  const startFixture = f.start;
  return Object.assign(f, reads, {
    hooks, answers, lookups, servers, inboxOf, observed, spawns: observed.spawns,
    inputs: async () => Promise.all(observed.spawns.map(async (each) => (JSON.parse(await each.stdin) as { input: unknown }).input)),
    /** What reached A's agent, in order (sends that went through). */
    sends: typed,
    start: async (extra: HostsStart = {}) => {
      const daemon = await startFixture({ outbound: { origins: telegramOrigins("http://127.0.0.1:1"), resolve }, plugins: { bundled: extra.bundled ?? [...bundledBut("inbox", "mail"), quietInboxes(hooks), hookedMail(hooks)] } });
      // The fake chat numbers its posts from 1 in each run (`post-<n>`), as v0.25.1's run did: its posts' refs are taken
      // in the seed's records, so this run's are numbered past them (a real chat's ids never repeat).
      const chat = f.channel;
      if (chat) for (let n = 0; n < 50; n++) chat.calls.push("(a post of the v0.25.1 run)");
      return daemon;
    },
    /** How many things typed into A's VM carry `words`. */
    given: (words: string) => typed().filter((text) => text.includes(words)).length,
    /**
     * A takes each turn typed to it and ends it, as they come (with `tick`, Inboxes' loop run between: what waits for A's
     * turn to end goes at its next run), until every one of `words` has been typed; then how many typed texts carry each.
     */
    answerUntil: async (words: readonly string[], options: { tick?: boolean; ms?: number } = {}) => {
      for (const deadline = Date.now() + (options.ms ?? 20_000); ;) {
        if (options.tick) await reads.inboxTick();
        const all = typed();
        for (let index = finished.count; index < all.length; index++) {
          await events([{ kind: "prompt-accepted", text: all[index]!, turn: `t${index}` }]);
          await events([{ kind: "turn-finished", text: "Done.", turn: `t${index}` }]);
          finished.count = index + 1;
        }
        if (words.every((word) => all.some((text) => text.includes(word)))) return Object.fromEntries(words.map((word) => [word, typed().filter((text) => text.includes(word)).length]));
        if (Date.now() > deadline) throw new Error(`A was never given ${words.filter((word) => !all.some((text) => text.includes(word))).join(", ")}`);
        await Bun.sleep(100);
      }
    },
  });
}
export type MailUpgradeGate = Awaited<ReturnType<typeof mailUpgradeGate>>;
export type { P5Gate };
