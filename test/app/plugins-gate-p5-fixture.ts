import { Database } from "bun:sqlite";
import { expect, spyOn } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { TIMING } from "../../src/app/mailbox";
import type { AgentEvent } from "../../src/core/agent-events";
import type { PluginContext, RouteBot, ToolCaller, TurnEvent } from "../../src/core/plugin";
import { guestSkillsRoot } from "../../src/infra/house-skills";
import { ScheduledTurns } from "../../src/infra/scheduled-turns";
import { waitFor } from "../helpers";
import { CronStore as V0231CronStore } from "../fixtures/cron-upgrade/v0.23.1/cron-store";
import { MessageStatusListeners as V0231Listeners } from "../fixtures/cron-upgrade/v0.23.1/message-status";
import { FAKE_HARNESS, FIXTURE, fakeHarness } from "./household-fixture";
import { A, B, QUEUED_THROUGH_ENDPOINT, S, bundledBut, configSnapshot, gateFixture, stoppedOnFailure, type Gate } from "./plugins-gate-fixture";

/*
 * The step-5 gate's seed (p5-design.md §9), the part P5.12a's rows need, on the step-3 gate's (plugins-gate-fixture.ts:
 * workspace W1 `work` with bots A and B, A's sideworker S, scouts on with blueprint `meter`; its daemon run once, every
 * bundled plugin on, so Scheduled tasks' own steps have run and the fixture's task of A, "Morning notes", has its turn
 * target). Added here:
 * - workspace W2 `home` with bot C;
 * - a scout run R of A's workspace, started once the daemon runs (`scoutRun`);
 * - the scheduled tasks below, written by v0.23.1's own `CronStore` (copied verbatim into test/fixtures/cron-upgrade) over
 *   that database, as a downgrade to v0.23.1 between two runs leaves them: no turn target; taken over as Scheduled tasks
 *   comes on (the first start after the upgrade from a v0.23.1 database is cron-upgrade-daemon.test.ts's);
 * - a fake harness that says when its bot is idle (`idle.now`, counting each look: a scheduled turn waits for an idle
 *   bot, and a retry loop would ask again and again) and has a skills directory (its VM mounts the skills folder).
 *
 * Time: core frames a scheduled turn late by the wall clock (more than two minutes after it was due), so the tasks sit
 * an hour or more in the past (`T0`, an hour's start: the ghost's hourly task falls due an hour after it, never inside a
 * row, whatever the time of day). The plugin's own clock (`clock.now`) starts at T0 + 5 s, and its scheduler runs only
 * when a row says so (`tick`: the callback its afterDrain registered, run through its own `ctx.timers`): Scheduled tasks
 * as Household ships it (its manifest, its module, its skill), activated with that clock and that callback kept instead
 * of a timer of each second (`activateWith`, src/plugins/cron/daemon.ts), and wrapped so a row can see what Household
 * gave it (`CronHooks`), as the step-3 gate spies on its pilots.
 *
 * The tasks (v0.23.1's), relative to T0:
 * - A's one-off "Pay the rent", due at T0 + 30 s, and A's "Look at the meters", every minute (T0 + 60 s first): bot-made;
 * - B's one-off "Water the plants", due at T0 + 150 s: owner-made;
 * - A's one-off "Morning coffee", fired at T0 − 4 min, its turn `delivered` when Household stopped: a run in flight;
 * - "Ghost's chore" of `ghost`, every hour: no workspace configures `ghost`, so it is never taken over.
 */

export const W1 = FIXTURE.house, W2 = "home", C = "keeper", GHOST = "ghost";
export const VM_OF = (pet: string, house = W1) => `household.${house}.${pet}`;
/** What a Scheduled tasks tool is called (`cron_*`), in the order the plugin gives them. */
export const CRON_TOOLS = ["cron_list", "cron_get", "cron_create", "cron_update", "cron_delete"];
/** How long a message may take to reach a bot's agent here (as the step-3 gate's `DELIVERED_MS` says why). */
export const DELIVERED = TIMING.batchMs + 15_000;
/** A window longer than a mailbox's first retry: what a retry loop would show within it. */
export const RETRY_WINDOW = TIMING.retryMs + 1_000;

/** One activation of the scheduled tasks plugin, as a row sees it. */
export interface CronActivation {
  /** Its ctx as Household gave it. */
  ctx: PluginContext;
  /** What happened in it, in order: `activate`, `afterDrain` (Household's call after its drain), `every` (its scheduler's
   * callback registered, by the plugin's own afterDrain). */
  steps: string[];
  /** The callback its afterDrain registered to run each second (what `ctx.timers.interval` would run). */
  tick?: () => void;
}

/** What a row sees of the scheduled tasks plugin's activations. Kept across them (as module state would be). */
export interface CronHooks {
  /** Each activation, in order. */
  activations: CronActivation[];
  /** Every caller handle a `cron_*` tool was given, every route bot handle a route was given, in order. */
  callers: ToolCaller[];
  routeBots: RouteBot[];
  /**
   * Run inside each tool call and each route request on a bot's path, with that call's handle (a row's probe); the
   * call goes on once what it returns has settled (a call parked).
   */
  during?: (ctx: PluginContext, handle: ToolCaller | RouteBot) => void | Promise<void>;
  /** Run inside `activate`, before the plugin's own. */
  activating?: (ctx: PluginContext) => void;
  /** Run inside `turns.afterDrain`, before the plugin's own. */
  afterDrain?: (ctx: PluginContext) => void;
  /** The plugin's turn-event listener throws for the first event this matches (and then no more). */
  throwOn?: (event: TurnEvent) => boolean;
  /** A statement the plugin runs through `ctx.storage.run` throws when this says so (a write failing, synchronously). */
  failRun?: (sql: string) => boolean;
}

/** Scheduled tasks as Household ships it (manifest, module, files, skill), on `clock`, seen through `hooks`. */
export function clockedCron(clock: { now: number }, hooks: CronHooks): BundledPlugin {
  const own = bundledPlugins().find((plugin) => (plugin.manifest as { household: { id: string } }).household.id === "cron")!;
  return {
    ...own,
    load: async () => {
      const module = await import("../../src/plugins/cron/daemon.ts");
      return {
        migrations: module.migrations,
        activate: (given: PluginContext) => {
          const activation: CronActivation = { ctx: given, steps: ["activate"] };
          hooks.activations.push(activation);
          hooks.activating?.(given);
          const turns = given.turns!, storage = given.storage!;
          // Its listener, as Household calls it: throwing once where a row says (a bug of its own, M7).
          const on: typeof turns.on = (listener) => turns.on((event) => {
            if (hooks.throwOn?.(event)) { hooks.throwOn = undefined; throw new Error("the listener's own mistake"); }
            listener(event);
          });
          // Its writes, as Household runs them: one failing where a row says.
          const run: typeof storage.run = (sql, params) => {
            if (hooks.failRun?.(sql)) { hooks.failRun = undefined; throw new Error("the disk said no"); }
            return storage.run(sql, params);
          };
          // Its scheduler's callback, kept for the row to run through the plugin's own timers (`P5Gate.tick`).
          const every = (tick: () => void) => { activation.steps.push("every"); activation.tick = tick; };
          const made = module.activateWith({ ...given, turns: { ...turns, on }, storage: { ...storage, run } }, { now: () => clock.now, every });
          const tools = made.tools!, routes = made.routes!, after = made.turns!;
          return {
            ...made,
            tools: { tools: () => tools.tools().map((tool) => ({ ...tool, call: async (caller: ToolCaller, args: Record<string, unknown>) => { hooks.callers.push(caller); await hooks.during?.(given, caller); return tool.call(caller, args); } })) },
            routes: routes.map((route) => ({ ...route, handle: async (request: Request, params: Record<string, string>, bot?: RouteBot) => { if (bot) { hooks.routeBots.push(bot); await hooks.during?.(given, bot); } return route.handle(request, params, bot); } })),
            turns: { ...after, afterDrain: () => { activation.steps.push("afterDrain"); hooks.afterDrain?.(given); return after.afterDrain(); } },
          };
        },
      };
    },
  };
}

/** The seeded tasks' ids, and the in-flight run's message. */
export interface Seeded { rent: string; meters: string; plants: string; coffee: string; ghost: string; inFlight: number }

/** v0.23.1's own scheduled tasks write the seed's tasks over the database (Household stopped). */
function seedTasks(path: string, T0: number): Seeded {
  const db = new Database(path);
  try {
    const listeners = new V0231Listeners();
    const old = new V0231CronStore(db, listeners);
    const local = (ms: number) => new Date(T0 + ms).toISOString().slice(0, 19);
    const rent = old.create(W1, A, { name: "Pay the rent", body: "Remind about the rent.", at: local(30_000) }, T0);
    const meters = old.create(W1, A, { name: "Look at the meters", body: "Look at the meters.", cron: "* * * * *" }, T0);
    const plants = old.create(W1, B, { name: "Water the plants", body: "Water the plants on the balcony.", at: local(150_000) }, T0);
    const coffee = old.create(W1, A, { name: "Morning coffee", body: "Make the morning coffee.", at: local(-5 * 60_000) }, T0 - 10 * 60_000);
    const fired = old.fire(old.get(W1, A, coffee.id), T0 - 4 * 60_000)!;
    // Its turn typed into A's agent before Household stopped: delivered, its run following it (v0.23.1's listener).
    db.transaction(() => {
      db.run("UPDATE messages SET status = 'delivered' WHERE id = ?", [fired.id]);
      listeners.notify({ id: fired.id, origin: "cron", from: "received", to: "delivered" });
    })();
    const ghost = old.create(W1, GHOST, { name: "Ghost's chore", body: "Sweep the porch.", cron: "0 * * * *" }, T0);
    return { rent: rent.id, meters: meters.id, plants: plants.id, coffee: coffee.id, ghost: ghost.id, inFlight: fired.id };
  } finally { db.close(); }
}

export interface Job { id: string; house: string; pet: string; name: string; at: string; cron: string | null; state: string; revision: number; target: string | null }
export interface Run { id: number; job: string; message: number; status: string }
export interface Turn { id: number; house: string; pet: string; status: string; text: string }

/**
 * The step-5 gate's seed for P5.12a (above), its daemon stopped: `start()` starts it with Scheduled tasks on the gate's
 * clock (every bot ready; A, B, S and C with their tokens).
 */
export async function p5Gate() {
  const g = await gateFixture({ houseSkills: true });
  // An hour's start, one to two hours ago: late by the wall clock, and no hourly task falls due within a row's minutes.
  const T0 = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
  const clock = { now: T0 + 5_000 };
  const hooks: CronHooks = { activations: [], callers: [], routeBots: [] };
  const idle = { now: true, looks: 0 };
  g.agents.set(FAKE_HARNESS, {
    ...fakeHarness(), skillsDirectory: ".fake-harness/skills",
    translate: (payload) => (payload as { events?: AgentEvent[] }).events ?? [],
    isIdle: async () => { idle.looks++; return idle.now; },
  });
  // The seed's VMs were made for its harness without a skills directory: made afresh at the first start, rather than
  // restarted then to apply the new mounts (a restart's notice and its looks at the bot are no row's).
  g.runtime.containers.clear();
  // What reached an agent: a `fake-send` into a VM that was there (the runtime records every attempt, one into a VM
  // not made yet included, which the mailbox then retries).
  const typed: { vm: string; text: string }[] = [];
  const exec = g.runtime.exec.bind(g.runtime);
  g.runtime.exec = async (container, command, ...rest) => {
    const result = await exec(container, command, ...rest);
    if (result.ok && command[0] === "fake-send") typed.push({ vm: container, text: command[1]! });
    return result;
  };
  /** The deliveries a turn's end has already taken (`take`): never the one a later wait is satisfied by. */
  const taken = new Set<number>();
  /** The first delivery into `vm` with `words`, not taken yet, from `from` on, once it has come: taken now, its text. */
  const take = async (vm: string, words: string, from = 0) => {
    const at = () => typed.findIndex((each, index) => index >= from && !taken.has(index) && each.vm === vm && each.text.includes(words));
    await waitFor(() => at() >= 0, DELIVERED);
    const index = at();
    taken.add(index);
    return typed[index]!.text;
  };
  await g.config.createHouse(W2);
  await g.config.addPet(W2, C, { title: "Keeper", agent: FAKE_HARNESS, key: "fake" });
  const seeded = seedTasks(g.database, T0);
  const cron = () => clockedCron(clock, hooks);

  const query = <T>(sql: string, ...params: unknown[]): T[] => {
    const db = new Database(g.database, { readonly: true });
    try { return db.query(sql).all(...(params as never[])) as T[]; } finally { db.close(); }
  };
  const startGate = g.start;
  const tokenOf = (house: string, pet: string) => g.gateway.policy.tokens.find((entry) => entry.house === house && entry.pet === pet);
  const p5 = Object.assign(g, {
    T0, clock, hooks, idle, seeded,
    /** Scheduled tasks on the gate's clock (`clockedCron`), for a start's bundled list. */
    cron,
    /** The bundled plugins, Scheduled tasks on the gate's clock. */
    bundled: () => [...bundledBut("cron"), cron()],
    /** Starts the daemon (Scheduled tasks on the gate's clock unless `extra` gives the bundled list); waits for C too. */
    start: async (extra: Parameters<Gate["start"]>[0] = {}) => {
      const daemon = await startGate({ ...extra, plugins: { bundled: p5.bundled(), ...extra.plugins } });
      return await stoppedOnFailure(daemon, () => waitFor(() => tokenOf(W2, C) !== undefined, 10_000));
    },
    /**
     * One run of the scheduler's callback, as the plugin's afterDrain registered it (the last activation's), through the
     * plugin's own timers (`ctx.timers`, as its interval would run it), the gate's clock moved on by `ms` first.
     */
    tick: async (ms = 0) => {
      clock.now += ms;
      const activation = hooks.activations.at(-1);
      if (!activation?.tick) throw new Error("the scheduler's callback has not been registered");
      const tick = activation.tick;
      await new Promise<void>((resolve, reject) => {
        try { activation.ctx.timers.timeout(() => { try { tick(); resolve(); } catch (error) { reject(error); } }, 0); } catch (error) { reject(error); }
      });
    },
    /** The last activation's ctx, as Household gave it. */
    ctx: () => hooks.activations.at(-1)!.ctx,
    query,
    jobs: () => query<Job>("SELECT id, house, pet, name, at, cron, state, revision, target FROM cron_jobs ORDER BY created, id"),
    job: (id: string) => query<Job>("SELECT id, house, pet, name, at, cron, state, revision, target FROM cron_jobs WHERE id = ?", id)[0],
    runs: (job?: string) => job === undefined ? query<Run>("SELECT id, job, message, status FROM cron_runs ORDER BY id") : query<Run>("SELECT id, job, message, status FROM cron_runs WHERE job = ? ORDER BY id", job),
    /** The scheduled turns kept (messages of origin `cron`). */
    turns: (pet?: string) => query<Turn>(`SELECT id, house, pet, status, text FROM messages WHERE origin = 'cron'${pet ? " AND pet = ?" : ""} ORDER BY id`, ...(pet ? [pet] : [])),
    /** The turn targets core issued. */
    targets: () => query<{ id: string; plugin: string; house: string; bot: string; incarnation: string }>("SELECT id, plugin, house, bot, incarnation FROM turn_targets ORDER BY created_at, id"),
    incarnation: (pet: string, house = W1) => g.read((store) => store.incarnations.current(house, pet)?.id),
    /** A tool call as `pet` of `house`: its answer's JSON, or the error's words. */
    callAs: async (house: string, pet: string, name: string, args: Record<string, unknown> = {}) => {
      const answer = await g.mcp(pet, { method: "tools/call", params: { name, arguments: args } }, house);
      if (answer.error) return { error: answer.error.message };
      const words = answer.result?.content?.[0]?.text ?? "";
      if (answer.result?.isError) return { error: words };
      try { return JSON.parse(words); } catch { return words; }
    },
    /** The tools `pet` of `house` lists. */
    tools: async (pet: string, house = W1) => (((await g.mcp(pet, { method: "tools/list" }, house)).result?.tools ?? []) as { name: string }[]).map((each) => each.name),
    /** What `pet`'s agent says it does, as the relay posts it (the agent API's `/events`). */
    eventsAs: async (house: string, pet: string, events: AgentEvent[]) => {
      const secret = readFileSync(`${g.paths.gatewaySecretsDir}/household-agent-api`, "utf8");
      const token = tokenOf(house, pet);
      const headers = { "x-household-secret": secret, "x-household-house": house, "x-household-pet": pet, ...(token?.placement === undefined ? {} : { "x-household-placement": token.placement }), ...(token ? { "x-household-generation": token.sha256 } : {}), "content-type": "application/json" };
      const answer = await fetch(`${g.gateway.policy.agentApi}/events`, { method: "POST", headers, body: JSON.stringify({ events }) });
      if (!answer.ok) throw new Error(`events answered ${answer.status}`);
    },
    /** How many times `vm`'s agent was given something with `words` in it (typed into its VM). */
    given: (words: string, vm = VM_OF(A)) => typed.filter((each) => each.vm === vm && each.text.includes(words)).length,
    /** How many deliveries there have been, into any VM: a cursor for `deliveredSince`. */
    deliveries: () => typed.length,
    /** The deliveries into `vm` from the cursor `from` on, their texts. */
    deliveredSince: (from: number, vm = VM_OF(A)) => typed.slice(from).filter((each) => each.vm === vm).map((each) => each.text),
    /**
     * `pet`'s agent takes its turn with `words` and ends it (a scheduled turn: nothing to reply to): the first delivery
     * with `words` no earlier turn's end took (from the cursor `from` on), so a previous one never stands for it.
     */
    finish: async (pet: string, words: string, house = W1, from = 0) => {
      const prompt = await take(VM_OF(pet, house), words, from);
      await p5.eventsAs(house, pet, [{ kind: "prompt-accepted", text: prompt, turn: words }]);
      await p5.eventsAs(house, pet, [{ kind: "turn-finished", text: "Done.", turn: words }]);
    },
    /**
     * `pet`'s agent takes the turns that carry each of `words` (one delivery may carry several: a batch) and ends each,
     * once all of them have come.
     */
    finishAll: async (pet: string, words: readonly string[], house = W1) => {
      const vm = VM_OF(pet, house);
      const index = (word: string) => typed.findIndex((each, at) => !taken.has(at) && each.vm === vm && each.text.includes(word));
      await waitFor(() => words.every((word) => index(word) >= 0), DELIVERED);
      for (const at of [...new Set(words.map(index))].sort((a, b) => a - b)) {
        taken.add(at);
        const turn = `turn-${at}`;
        await p5.eventsAs(house, pet, [{ kind: "prompt-accepted", text: typed[at]!.text, turn }]);
        await p5.eventsAs(house, pet, [{ kind: "turn-finished", text: "Done.", turn }]);
      }
    },
    /**
     * The owner writes `words` to `pet` in the web chat and the bot answers there: exactly one delivery into its VM since
     * the message was kept carries it; the bot's `reply` is sent (to that chat's place) and shown in that chat; and by
     * then nothing else, nor the message again, has been typed into its VM.
     */
    chat: async (pet: string, words: string, house = W1) => {
      const vm = VM_OF(pet, house);
      const from = typed.length;
      const page = (await g.api("GET", `/api/houses/${house}/pets/${pet}/chat`))!.body as { incarnation: string | null };
      const sent = (await g.api("POST", `/api/houses/${house}/pets/${pet}/chat/messages`, { text: words, incarnation: page.incarnation }))!;
      expect([words, sent.status]).toEqual([words, 200]);
      const prompt = await take(vm, words, from);
      expect([words, typed.slice(from).filter((each) => each.vm === vm && each.text.includes(words)).length]).toEqual([words, 1]);
      await p5.eventsAs(house, pet, [{ kind: "prompt-accepted", text: prompt, turn: words }]);
      const place = /"place":\{"id":"([^"]+)"/.exec(prompt.slice(prompt.lastIndexOf("<household-message")))?.[1];
      const reply = `answered: ${words}`;
      const said = await p5.callAs(house, pet, "reply", { text: reply, ...(place ? { place } : {}) });
      expect([words, said]).toEqual([words, expect.objectContaining({ place: expect.stringMatching(/^pet:/) })]);
      await p5.eventsAs(house, pet, [{ kind: "turn-finished", text: reply, turn: words }]);
      const entries = ((await g.api("GET", `/api/houses/${house}/pets/${pet}/chat/messages`))!.body as { entries?: { body?: { text?: string } }[] }).entries ?? [];
      expect(entries.map((entry) => entry.body?.text)).toContain(reply);
      // Its turn over, the reply shown: the bot was given that message once, and nothing else meanwhile.
      expect([words, typed.slice(from).filter((each) => each.vm === vm).map((each) => each.text)]).toEqual([words, [prompt]]);
    },
    /** The plugin's state as the API lists it (and why, when not working fully). */
    pluginState: async (id: string) => {
      const plugin = (((await g.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins).find((each) => each.id === id);
      return plugin?.reason ? `${plugin.state}: ${plugin.reason}` : plugin?.state;
    },
    /** A scout run of `meter` in W1, started through the owner's API: its name, once its VM is there. */
    scoutRun: async () => {
      const answer = await g.api("POST", `/api/houses/${W1}/scout-runs`, { task: "Read the meter", network: ["meter.example.com"] });
      expect(answer!.status).toBe(201);
      const run = (answer!.body as { id: string }).id;
      await waitFor(() => g.runtime.containers.has(VM_OF(run)), 10_000);
      return run;
    },
    /** The skills in the folder bots' VMs mount (what is put aside left out). */
    skills: () => existsSync(guestSkillsRoot(g.paths.stateDir)) ? readdirSync(guestSkillsRoot(g.paths.stateDir)).filter((name) => !name.startsWith(".")).sort() : [],
    /** Lines of the event log after `mark` (a count of lines). */
    linesSince: (mark: number) => g.lines.slice(mark),
  });
  return p5;
}
export type P5Gate = Awaited<ReturnType<typeof p5Gate>>;

/**
 * The gate's daemon started, the turn of the message the step-3 seed queued for A through the endpoint ended: the
 * daemon. Scheduled tasks is on unless household.yaml says otherwise.
 */
export async function p5Started(g: P5Gate, extra: Parameters<P5Gate["start"]>[0] = {}) {
  const daemon = await g.start(extra);
  // The message the step-3 seed queued through the endpoint reaches A (its caller hung up long ago): its turn ends. (The
  // other, "queued before the start", was typed in the seed's own run; its VM made afresh here, it is not typed again.)
  return await stoppedOnFailure(daemon, () => g.finishAll(A, [QUEUED_THROUGH_ENDPOINT]));
}

/**
 * Who is admitted when a scheduled turn commits (`Delivery.acceptScheduled`, after the commit): the ids, as core hands
 * them on, spied on scheduled turns' core side until `restore`.
 */
export function spyAdmissions() {
  const admitted: number[] = [];
  const original = ScheduledTurns.prototype.schedule;
  const spy = spyOn(ScheduledTurns.prototype, "schedule").mockImplementation(function (this: ScheduledTurns, origin, house, bot, task, admit) {
    return original.call(this, origin, house, bot, task, admit && ((message) => { admitted.push(message.id); admit(message); }));
  });
  return { admitted, restore: () => spy.mockRestore() };
}

/**
 * What P5.12a's rows compare (p5-design.md §9, snapshots): household.yaml (values and comments, its plugins' section
 * apart); Scheduled tasks' rows (every task, every run with its message and status, how many history entries); the turn
 * targets; its timezone key; the owners' versions; every message (status and origin); the skills folder bots mount; the
 * gateway's rules and the bots it admits.
 */
export function p5Snapshot(g: P5Gate) {
  return {
    config: configSnapshot(g),
    jobs: g.query("SELECT id, house, pet, name, body, at, cron, localAt, revision, state, target FROM cron_jobs ORDER BY id"),
    runs: g.query("SELECT id, job, message, status FROM cron_runs ORDER BY id"),
    events: g.query<{ n: number }>("SELECT count(*) AS n FROM cron_events")[0]!.n,
    targets: g.query("SELECT id, plugin, house, bot, incarnation FROM turn_targets ORDER BY id"),
    timezone: g.query<{ value: string }>("SELECT value FROM state WHERE key = 'cron.timezone'")[0]?.value ?? null,
    owners: g.query("SELECT owner, version FROM owner_versions ORDER BY owner"),
    messages: g.query<{ id: number; pet: string; origin: string; status: string }>("SELECT id, house, pet, origin, status FROM messages ORDER BY id"),
    skills: g.skills(),
    gateway: { rules: g.gateway.policy.rules, admitted: g.gateway.policy.tokens.map(({ house, pet }) => `${house}/${pet}`).sort() },
  };
}

/** The header of a scheduled turn's text (its frame's one line of JSON): what it says of its task. */
export const headerOf = (text: string) => (JSON.parse(text.split("\n")[2]!) as { task: { id: string; name: string; scheduled: string; late?: true } }).task;

export { A, B, S };
