import type { PlaceLink } from "./chat";
import { assertWorkspaceCapacity, requestedResources, workspaceBudget, type ResourceAllocation } from "../core/resources";
import { sideworkerProjection, workspaceAllocations } from "../core/agent-records";
import type { AgentRecordStore } from "../infra/agent-record-store";
import type { MessageRef } from "../core/channel";
import { channelKey, parsePlaceKey, petPlaceKey } from "../core/channels";
import { houseFeatures } from "../core/house-features";
import { agentOf, type Agents } from "./agents";
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { PET_WORKSPACE, type House, type Household, type Pet } from "../core/household";
import type { PetIdentity } from "../infra/agent-api";
import type { KeyValueStore } from "../infra/sqlite-store";
import type { McpTool } from "../infra/mcp-server";
import type { SideworkerWorktree } from "./sideworker-workspace";
import type { PostedNotice } from "../core/channel";
import { cardText, html } from "../core/card";
import { HouseholdError } from "../core/errors";

/** What a bot is told of a paused workspace: that, never why (the reason is its owner's). */
const PAUSED = "This workspace is paused: no sideworker can start in it now";
import { botErrors, failureLog, type BotErrors } from "./bot-errors";

/** Resolved adapter settings captured at spawn; credential values never enter worker state. */
export interface SideworkerLaunch {
  agent: string;
  key: string;
  model: string;
  reasoningEffort?: string;
  mode?: string;
  settings?: Record<string, string>;
}

export interface SideworkerRecord {
  channel?: string;
  originPlace?: string;
  place?: string;
  placement?: "same" | "thread";
  house: string;
  name: string;
  parent: string;
  parentHome?: string;
  profile?: string;
  launch?: SideworkerLaunch;
  cwd: string;
  /** Its own git worktree (`cwd` is in it): the branch, from the parent's commit `base`. */
  worktree?: { branch: string; base: string };
  createdAt: number;
  cpus: number;
  memoryMiB: number;
  idleSince?: number;
  remindedAt?: number;
  /** Desired removal remains durable until VM reconciliation succeeds. */
  closing?: boolean;
  /** Household's notice in the parent's place that it was spawned (with a button to its thread): rewritten when it closes. */
  announcement?: PostedNotice;
  /**
   * Still starting: its task is not given yet (kept here so a Household restart meanwhile resumes the start).
   * `reused`: its name was used before, so its thread may hold an earlier worker's history and is never removed.
   */
  starting?: { task: string; reused?: boolean; /** Restored from a backup still starting: its task is sent again, said so. */ restored?: true };
}
/** Stable across daemon restarts: the task is queued once and precedes startup follow-ups. */
export const sideworkerTaskRef = (worker: Pick<SideworkerRecord, "name" | "createdAt">) =>
  `sideworker-task:${worker.name}:${worker.createdAt}` as MessageRef;

export const SIDEWORKER_HOME = "/home/worker";
/** The notice in its parent's place while a worker's VM starts: posted at once, rewritten when it is up or failed. */
export function sideworkerStarting(worker: Pick<SideworkerRecord, "name" | "parent" | "cwd" | "worktree">): string {
  return cardText({ title: `⏳ Starting sideworker ⛏️ ${html(worker.name)}…`,
    facts: [`Started by: ${html(worker.parent)}`, `Folder: <code>${html(worker.cwd)}</code>`, ...(worker.worktree ? [`Branch: <code>${html(worker.worktree.branch)}</code>`] : [])],
    note: "Its VM is starting; this can take a few minutes. Its task goes to it once it is ready." });
}
/** The same notice when the worker did not come up: why, and that nothing of it runs. */
export function sideworkerFailed(worker: Pick<SideworkerRecord, "name">, reason: string): string {
  return cardText({ title: `❌ Sideworker ⛏️ ${html(worker.name)} did not start`, note: html(reason) });
}
/** The notice in its parent's place that a worker restored from a backup is started again, its task sent again. */
export function sideworkerRestored(worker: Pick<SideworkerRecord, "name">): string {
  return cardText({ title: `⛏️ ${html(worker.name)} was restored from a backup`, note: "Its task is sent again: it may already have had it before the backup was made." });
}
/** The notice in its parent's place that a worker was spawned (a button to its thread goes under it). */
export function sideworkerSpawned(worker: Pick<SideworkerRecord, "name" | "parent" | "cwd" | "worktree">): string {
  return cardText({ title: `✅ Spawned new sideworker ⛏️ ${html(worker.name)}`,
    facts: [`Started by: ${html(worker.parent)}`, `Folder: <code>${html(worker.cwd)}</code>`, ...(worker.worktree ? [`Branch: <code>${html(worker.worktree.branch)}</code>`] : [])] });
}
/** The same notice once the worker is closed: its VM is gone; its thread and shared project files stay. */
export function sideworkerFinished(worker: Pick<SideworkerRecord, "name">): string {
  return cardText({ title: `⏹ Sideworker ⛏️ ${html(worker.name)} finished`, note: "Its VM is removed; its thread and the shared project files remain." });
}
export const SIDEWORKER_IDLE_MS = 30 * 60_000;
/**
 * Where the sideworkers' name history is kept (`.used-names`, `.used-by`); their records were kept under the key
 * itself until they moved into the agents' records (infra/sqlite-schema.ts `agentsFromRecords`).
 */
export const SIDEWORKER_STATE_KEY = "sideworkers.v1";
const STATE_KEY = SIDEWORKER_STATE_KEY;
export interface SideworkerDeps {
  /**
   * What runs in each workspace besides its configured bots (core/agent-records.ts `workspaceAllocations`: the
   * daemon's, with its bots' VMs); without it, the agents' records alone.
   */
  allocations?(house: string): ResourceAllocation[];
  /** The spawned agents' records, where each worker's is kept (its own data, `SideworkerRecord`, as the role's). */
  registry: AgentRecordStore;
  /**
   * Where a worker's parent is, as Chat validated it (`Chat.spawnPlace`): the channel, the place it is in and that
   * place's public id. Throws when there is none it may spawn from.
   */
  place(house: string, pet: string, place?: string): { channel: string; origin: string; publicOrigin: string; /** A built-in channel's: a helper gets its own place there, never a shared one. */ ownPlace?: true };
  store: KeyValueStore;
  agents: Agents;
  /**
   * Captured before it is removed, run after: a notice in its thread says it stopped, and the thread stays. With
   * `remove` (a worker that never started) its thread goes instead.
   */
  prepareClosedNotice?(house: string, name: string, remove?: boolean): () => Promise<void>;
  /** A worker being spawned is told in its parent's place (`text`); resolves to that notice's handle. */
  announce?(worker: SideworkerRecord, text: string): Promise<PostedNotice | undefined>;
  /** The address of the worker's own thread, while it runs; undefined where there is none. */
  threadLink?(worker: SideworkerRecord): Promise<PlaceLink | undefined>;
  /** The worker's notice (`announce`) says `text` now; with `link`, a button under it opens the worker's thread. */
  rewrite?(worker: SideworkerRecord, notice: PostedNotice, text: string, link?: PlaceLink): Promise<void>;
  /** A name used again: the home kept from its earlier worker starts a new agent session, not the old one. */
  /**
   * Resets the session in the home under `name`, only while its recorded owner is still `owner` (as the spawn was asked).
   * `stillAsked` is called under the home's lock, immediately before the reset: it throws when the spawn no longer
   * stands (its bot lost its access, or was replaced, while the lock was waited for).
   */
  resetSession?(house: string, name: string, agent: string, owner?: string, stillAsked?: () => void): Promise<void>;
  /** The incarnation the home under the name is recorded as owned by now. */
  homeOwner?(house: string, name: string): string | undefined;
  configured(): Promise<Household>;
  /**
   * Why the workspace (its config `house`, as just read) is paused: its config cannot apply, its agents wait. No worker
   * is admitted in it meanwhile. Undefined when it runs.
   */
  paused?(house: House, household: Pick<Household, "houses">): string | undefined;
  /** Whether a worker of bot `parent` would write a home or skills a backup is copying now: none spawns meanwhile. */
  backupHeld?(house: string, parent: string): boolean;
  /**
   * Whether the workspace (its config `house`, as given, in `household`) is paused or would be: its config drives no
   * cleanup then, so a worker whose bot it no longer lists is kept (not placed) until the config is fixed. Asks nothing
   * of the runtime.
   */
  frozen?(house: House, household: Pick<Household, "houses">): boolean;
  reload(): Promise<unknown>;
  /**
   * The worker's VM and Docker disk are to go (a deletion intent, app/deletions.ts): said before the reload that
   * removes them, and again for every worker found closing, so none is left behind. Without it a closed worker's VM is
   * only stopped and kept.
   */
  discard?(house: string, name: string, parent: string): void;
  /** Whether that deletion is still to be carried out (a reload could not remove the VM): the worker is not closed yet. */
  discarding?(house: string, name: string): boolean;
  /**
   * Whether a name is taken otherwise than by a configured bot or a worker: an agent still placed under it, a VM of this
   * Household under it (the live inventory), or a deletion not carried out yet.
   */
  reserved?(house: string, name: string, parent: string): Promise<boolean> | boolean;
  /** Runs a worker's admission (its last checks and its record) on the daemon's reload queue. */
  admit?<T>(job: () => Promise<T>): Promise<T>;
  /** The bot's incarnation while it is active (`activity`), else undefined: a spawn is bound to the one it was asked by. */
  parentIdentity?(house: string, pet: string): string | undefined;
  /**
   * A worker admitted under `name`: its incarnation, bound to its bot's (`IncarnationStore`). Resolves to its id, if
   * one was made: recorded with the worker's record, in the same transaction.
   */
  incarnate?(house: string, name: string, parent: string): string | undefined;
  /**
   * A worker's record about to be dropped: its incarnation is retired first unless a deletion of its VM is in force
   * (which retires it once the VM is gone). A start that failed before any VM, a close, a removed bot's: the name is free
   * again. Before the record goes: a crash between leaves a record with no live incarnation, which the next start drops
   * (`dropUnidentified`).
   */
  dropped?(house: string, name: string): void;
  resolveDirectory(house: string, pet: string, cwd: string): Promise<string | undefined>;
  /** A git worktree for the worker, made in the parent's VM; undefined when `cwd` is in no repository. */
  makeWorktree?(house: string, parent: string, cwd: string, name: string): Promise<SideworkerWorktree | undefined>;
  ready(house: string, pet: string): Promise<boolean>;
  /**
   * Whether the worker cannot run now (it, or its bot, is unavailable): its start waits, kept, for the reload that
   * places it again (`resumeStarts`), never rolled back.
   */
  held?(house: string, pet: string): boolean;
  /** Whether the worker is placed now (what a waiting start goes on from, `resumeStarts`). */
  placed?(house: string, pet: string): boolean;
  /** Confirm the worker's destination exists before handing it any task. */
  ensurePlace?(house: string, pet: string): Promise<void>;
  dispatch(caller: PetIdentity, to: string, task: string, ref?: MessageRef): Promise<unknown>;
  releaseDelivery?(house: string, pet: string): void;
  pendingMessages?(house: string, pet: string): number;
  isIdle(house: string, pet: string): Promise<boolean>;
  send(house: string, pet: string, text: string): void;
  log(message: string): void;
  /** What its parent may be told of a failed start (app/bot-errors.ts); the owner's log has the rest. */
  botErrors?: BotErrors;
  now?(): number;
}

/** Durable workers reuse the pet lifecycle and channel routing, without becoming editable config pets. */
export class Sideworkers {
  private records: SideworkerRecord[];
  /** Each record's id among the agents' records (`AgentIdentity.agentId`): the same object for its whole life here. */
  private readonly ids = new WeakMap<SideworkerRecord, string>();
  private readonly usedNames: Set<string>;
  /** Which bot last used each name (`house/name`): a name goes to another bot only with a fresh home. */
  private readonly usedBy: Record<string, string>;
  private readonly closedNotices = new Map<string, () => Promise<void>>();
  /** Records whose close (or rolled-back start) is under way here: that close finishes them, not `vmDeleted`. */
  private readonly closingNow = new Set<SideworkerRecord>();
  /** Workers being spawned: their first start is no restart, and their task is still to come. */
  private readonly spawning = new Set<string>();
  /** The background start of each worker being spawned (never rejects). */
  private readonly starts = new Map<string, Promise<void>>();
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private readonly now: () => number;
  private readonly botErrors: BotErrors;
  constructor(private readonly deps: SideworkerDeps) {
    this.botErrors = deps.botErrors ?? botErrors(failureLog((text) => deps.log(text)));
    this.records = deps.registry.list("sideworker").map((row) => {
      const record = JSON.parse(row.data) as SideworkerRecord;
      this.ids.set(record, row.agentId);
      return record;
    });
    this.usedNames = new Set(JSON.parse(deps.store.get(`${STATE_KEY}.used-names`) ?? "[]"));
    this.usedBy = JSON.parse(deps.store.get(`${STATE_KEY}.used-by`) ?? "{}");
    this.now = deps.now ?? Date.now;
    // A start a restart cut off: no restart notice for it, its start is resumed (`start`).
    for (const worker of this.records) if (worker.starting && !worker.closing) this.spawning.add(`${worker.house}/${worker.name}`);
    // A close a restart cut off: its VM still goes.
    for (const worker of this.records) if (worker.closing) deps.discard?.(worker.house, worker.name, worker.parent);
  }
  /**
   * The names of every sideworker the bot has had (running or closed, as kept to hand a name back to the bot that used
   * it): their private homes are its, and go with its files when it is deleted.
   */
  formerOf(house: string, pet: string): string[] {
    const names = Object.entries(this.usedBy).filter(([key, parent]) => parent === pet && key.startsWith(`${house}/`)).map(([key]) => key.slice(house.length + 1));
    return [...new Set([...names, ...this.list(house).filter((worker) => worker.parent === pet).map((worker) => worker.name)])];
  }
  /** Whether the name was a sideworker's (it stays used for good). */
  usedName(house: string, name: string): boolean { return this.usedNames.has(`${house}/${name}`); }
  /**
   * A deleted bot's sideworker names are no longer handed back to a bot of its name (they stay used: no other bot gets
   * them either): a bot made again under the name never takes up its predecessor's workers, homes or worktrees.
   */
  forgetBot(house: string, pet: string): void {
    const gone = Object.keys(this.usedBy).filter((key) => key.startsWith(`${house}/`) && this.usedBy[key] === pet);
    if (!gone.length) return;
    this.persist(this.records, this.usedNames, Object.fromEntries(Object.entries(this.usedBy).filter(([key]) => !gone.includes(key))));
    for (const key of gone) delete this.usedBy[key];
  }
  /**
   * At the start: the records whose worker has no identity (a crash between its incarnation retired and its record
   * dropped) go, before any start is resumed. Resolves to them (their VMs, if any, are the caller's to delete).
   */
  dropUnidentified(identified: (house: string, name: string) => boolean): SideworkerRecord[] {
    const gone = this.records.filter((worker) => !identified(worker.house, worker.name));
    if (gone.length) this.persist(this.records.filter((worker) => !gone.includes(worker)));
    for (const worker of gone) this.spawning.delete(`${worker.house}/${worker.name}`);
    return gone.map((worker) => structuredClone(worker));
  }
  list(house: string): SideworkerRecord[] { return this.records.filter(item => item.house === house).map(item => structuredClone(item)); }
  /** What runs in the workspace besides its configured bots (`SideworkerDeps.allocations`). */
  private allocations(house: string): ResourceAllocation[] { return this.deps.allocations?.(house) ?? workspaceAllocations(this.deps.registry.live(house), house); }
  async resources(caller: PetIdentity) {
    const house = (await this.deps.configured()).houses.find(h => h.name === caller.house);
    if (!house) throw new HouseholdError("Unknown workspace");
    return workspaceBudget(house, this.allocations(house.name));
  }
  worker(house: string, name: string) { return this.records.find(item => item.house === house && item.name === name); }
  /**
   * What a worker is told when its VM started again after its spawn (a Household update or restart, a changed
   * launch): its session may be new, so it hears what happened and decides itself whether to go on. Nothing for a
   * worker still being spawned or closing, or for a bot that is no worker.
   */
  restartNotice(house: string, name: string): string | undefined {
    const worker = this.worker(house, name);
    if (!worker || worker.closing || this.spawning.has(`${house}/${name}`)) return undefined;
    return `Household: your VM was restarted (a Household update, a restart or a changed launch). Your agent session may be a new one, without your earlier conversation. Your home, your working directory ${worker.cwd} with its uncommitted changes, and your Docker data are as they were; running processes are not. Your task came from your parent ${worker.parent}: decide yourself whether to pick it up where it stopped, and tell your parent or your human if it matters. This is a notice, not a new task.`;
  }
  /**
   * The records as they are to be (`next`, with the names in use), written first, in one transaction: the names, then
   * the records (one gone from `next` is removed, a new one registered), then `also` (what goes with them: a new
   * worker's incarnation). Memory takes them only once written; a failed write throws with memory and the records as
   * they were. Every change to the records goes through this or `patch`.
   */
  private persist(next: SideworkerRecord[], names: ReadonlySet<string> = this.usedNames, by: Readonly<Record<string, string>> = this.usedBy, also?: (agentId: (record: SideworkerRecord) => string) => void): void {
    const ids = new Map<SideworkerRecord, string>();
    const registry = this.deps.registry;
    registry.transaction(() => {
      this.deps.store.set(`${STATE_KEY}.used-names`, JSON.stringify([...names]));
      this.deps.store.set(`${STATE_KEY}.used-by`, JSON.stringify(by));
      for (const record of next) ids.set(record, this.ids.get(record) ?? `agt-${randomBytes(12).toString("hex")}`);
      const kept = new Set(ids.values());
      // The store as `next` says, whatever memory held: a record only the store still has goes too (`vmDeleted`).
      for (const row of registry.list("sideworker")) if (!kept.has(row.agentId)) registry.delete(row.agentId);
      for (const record of next) {
        const agentId = ids.get(record)!;
        if (!registry.update(agentId, sideworkerProjection(record), JSON.stringify(record))) {
          registry.insert({ agentId, house: record.house, name: record.name, role: "sideworker", parent: record.parent, created: record.createdAt }, sideworkerProjection(record), JSON.stringify(record));
        }
      }
      also?.((record) => ids.get(record)!);
    });
    for (const [record, agentId] of ids) this.ids.set(record, agentId);
    this.records = next;
  }
  /**
   * A change of one record's fields (`undefined` drops one), written first, then taken in place (callers keep the same
   * object). A record no longer listed changes in memory only.
   */
  private patch(record: SideworkerRecord, changes: { [K in keyof SideworkerRecord]?: SideworkerRecord[K] | undefined }): void {
    const next = Object.fromEntries(Object.entries({ ...record, ...changes }).filter(([, value]) => value !== undefined)) as unknown as SideworkerRecord;
    const agentId = this.ids.get(record);
    if (this.records.includes(record) && agentId !== undefined) this.deps.registry.update(agentId, sideworkerProjection(next), JSON.stringify(next));
    for (const key of Object.keys(record)) delete (record as unknown as Record<string, unknown>)[key];
    Object.assign(record, next);
  }
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const result = this.queue.then(job);
    this.queue = result.catch(() => {});
    return result;
  }
  /**
   * A removed parent removes its workers; a paused parent pauses them, preserving their conversations. A bot configured
   * by hand under a worker's name is held back by the daemon until the worker's record is gone (`released`).
   */
  /**
   * `frozen`: the workspaces paused, as the caller decided it (a reload, by its own verdict); none given, as `frozen`
   * (the dependency) says of each.
   */
  expanded(configured: Household, frozen: ReadonlySet<string> = new Set(configured.houses.filter(house => this.deps.frozen?.(house, configured)).map(house => house.name))): Household {
    // A paused workspace's workers all stay, whatever its config lists; those whose bot it lacks are not placed.
    const valid = this.records.filter(worker => frozen.has(worker.house) || configured.houses.some(house => house.name === worker.house && house.pets.some(pet => pet.name === worker.parent)));
    if (valid.length !== this.records.length) {
      // Their deletions asked first (a crash after leaves them asked, the records still there: retired then), then the
      // records go, written before they leave memory.
      for (const worker of this.records) if (!valid.includes(worker)) this.deps.discard?.(worker.house, worker.name, worker.parent);
      const gone = this.records.filter((worker) => !valid.includes(worker));
      for (const worker of gone) this.deps.dropped?.(worker.house, worker.name);
      this.persist(valid);
    }
    return { ...configured, houses: configured.houses.map(house => {
      const workers = this.list(house.name).filter(worker => !worker.closing && house.pets.some(pet => pet.name === worker.parent));
      const pets: Pet[] = workers.map(worker => {
        const parent = house.pets.find(pet => pet.name === worker.parent)!;
        return { ...parent, ...(worker.launch ? { ...worker.launch, reasoningEffort: worker.launch.reasoningEffort, mode: worker.launch.mode, settings: worker.launch.settings } : {}),
          enabled: parent.enabled !== false && houseFeatures(house).sideworkers,
          originPlace: worker.originPlace,
          ...(worker.placement === "same" ? { chatPlace: worker.originPlace } : {}),
          name: worker.name, title: worker.name, emoji: "⛏️", aliases: [], cpus: worker.cpus, memoryMiB: worker.memoryMiB,
          sideworker: { parent: worker.parent, cwd: worker.cwd, ...(worker.parentHome ? { parentHome: worker.parentHome } : {}), ...(worker.worktree ? { branch: worker.worktree.branch } : {}) } };
      });
      return { ...house, pets: [...house.pets, ...pets], channels: house.channels.map(channel => ({ ...channel,
        pets: [...channel.pets, ...workers.filter(worker => channel.pets.includes(worker.parent) && channelKey(channel) === (worker.channel ?? parsePlaceKey(worker.announcement?.place)?.channel)).map(worker => worker.name)],
        // Adding a worker must never make an existing one-pet channel's default ambiguous.
        ...(channel.default || channel.pets.length !== 1 ? {} : { default: channel.pets[0] }),
      })) };
    }) };
  }
  /**
   * A worker's record is gone: a bot configured under its name (by hand, while it ran) was held back until now, and a
   * reload places it. A failed reload has logged its own error, redacted; this says only that the bot waits for the next.
   */
  private async released(house: string, name: string): Promise<void> {
    try {
      if ((await this.deps.configured()).houses.find(each => each.name === house)?.pets.some(pet => pet.name === name)) await this.deps.reload();
    } catch { this.deps.log(`bot ${house}/${name}: not started after its name was freed (see the reload's error); the next reload starts it`); }
  }
  private launch(config: Household, house: string, pet: Pet): { launch: SideworkerLaunch; home: string } {
    const found = agentOf(this.deps.agents, pet, config.keys, house);
    if ("problem" in found) throw new HouseholdError(found.problem);
    return { home: found.agent.home, launch: { agent: found.agent.name, key: found.key.name, model: found.model,
      ...(found.reasoningEffort === undefined ? {} : { reasoningEffort: found.reasoningEffort }), ...(found.mode === undefined ? {} : { mode: found.mode }), ...(found.settings ? { settings: { ...found.settings } } : {}) } };
  }
  async profiles(caller: PetIdentity) {
    const config = await this.deps.configured();
    const house = config.houses.find(item => item.name === caller.house);
    const parent = house?.pets.find(item => item.name === caller.pet);
    if (!house || !parent) throw new HouseholdError("Only configured bots may select sideworker profiles");
    return { inherited: this.launch(config, house.name, parent).launch,
      profiles: (house.sideworkerProfiles ?? []).map(profile => ({ name: profile.name, ...this.launch(config, house.name, profile).launch })) };
  }
  /**
   * The captured origin still holds: the saved config (`saved`) lists the bot in its channel, and Chat still resolves it
   * (by its public id, so not the bot's later turns) to the same channel. Chat's applied view alone is not enough:
   * until a pending reload is done it keeps a channel the saved config dropped.
   */
  private stillThere(caller: PetIdentity, captured: { channel: string; publicOrigin: string; ownPlace?: true }, saved: House): boolean {
    // The web chat is in no config: every bot the saved config has is in it.
    const listed = captured.ownPlace ? saved.pets.some(pet => pet.name === caller.pet) : saved.channels.some(channel => channelKey(channel) === captured.channel && channel.pets.includes(caller.pet));
    if (!listed) return false;
    try { return this.deps.place(caller.house, caller.pet, captured.publicOrigin).channel === captured.channel; }
    catch { return false; }
  }
  spawn(caller: PetIdentity, input: { cpus?: number; memoryMiB?: number; cwd: string; task: string; name?: string; profile?: string; worktree?: boolean; place?: string; placement?: "same" | "thread" }, signal?: AbortSignal): Promise<SideworkerRecord> {
    if (input.place !== undefined && typeof input.place !== "string") return Promise.reject(new HouseholdError("place must be a place.id"));
    if (input.placement !== undefined && !["same", "thread"].includes(input.placement)) return Promise.reject(new HouseholdError("placement must be same or thread"));
    // The calling conversation, captured as the call came in: later turns of the bot do not move it.
    let destination: ReturnType<SideworkerDeps["place"]>;
    try { destination = this.deps.place(caller.house, caller.pet, input.place); }
    catch (error) { return Promise.reject(error); }
    // The bot's identity as it asked, before any wait (the queue, the config's read): checked again before the worker is
    // published, and before its worktree is made (in the bot's own VM: outside the home's lock, never holding the
    // bot's own saves while git works).
    const admittedUnder = this.deps.parentIdentity?.(caller.house, caller.pet);
    if (this.deps.parentIdentity && admittedUnder === undefined) return Promise.reject(new HouseholdError("Your bot is being deleted: no sideworker is spawned"));
    const stillAsked = () => {
      // Its call fenced by its bot's admission (`revocations`): a bot that lost its access meanwhile, even one placed
      // again since, gets no worktree, no session reset, no worker.
      if (signal?.aborted) throw new HouseholdError("Your bot lost its access while this sideworker was being prepared: it is not spawned");
      if (this.deps.parentIdentity && this.deps.parentIdentity(caller.house, caller.pet) !== admittedUnder) throw new HouseholdError("Your bot was deleted or replaced while this sideworker was being prepared: it is not spawned");
    };
    // A name used before: its home, as recorded now, is the one whose session is reset (never one taken since).
    const formerHome = input.name === undefined ? undefined : this.deps.homeOwner?.(caller.house, input.name);
    return this.serial(async () => {
      const config = await this.deps.configured();
      const house = config.houses.find(item => item.name === caller.house);
      const parent = house?.pets.find(item => item.name === caller.pet);
      if (!house || !parent || parent.enabled === false) throw new HouseholdError("Only an enabled bot may spawn sideworkers");
      if (this.deps.paused?.(house, config) !== undefined) throw new HouseholdError(PAUSED);
      if (this.deps.backupHeld?.(house.name, parent.name)) throw new HouseholdError("Your home is being backed up for a moment: spawn the sideworker again shortly");
      if (!houseFeatures(house).sideworkers) throw new HouseholdError("Sideworkers are disabled in this workspace. Ask your human to enable them in Workspace Settings.");
      if (input.profile !== undefined && (typeof input.profile !== "string" || !input.profile)) throw new HouseholdError("profile must name a configured workspace sideworker profile");
      const selected = input.profile === undefined ? parent : house.sideworkerProfiles?.find(profile => profile.name === input.profile);
      if (!selected) throw new HouseholdError(`Unknown sideworker profile '${input.profile}'; use sideworker_profiles`);
      const inherited = this.launch(config, house.name, parent);
      const parentHome = inherited.home;
      if (parentHome === SIDEWORKER_HOME) throw new HouseholdError("Parent home conflicts with the private worker home");
      const { launch } = this.launch(config, house.name, selected);
      // Pet-only settings follow the parent even when a profile selects another model/key.
      const adapter = this.deps.agents.get(launch.agent);
      for (const setting of adapter?.settings ?? []) {
        if (!setting.petOnly) continue;
        const value = parent.settings?.[setting.key];
        if (value !== undefined && inherited.launch.agent === launch.agent) (launch.settings ??= {})[setting.key] = value;
      }
      // The bot sizes each worker for its job: there is no workspace default to fall back on.
      if (input.cpus === undefined || input.memoryMiB === undefined) throw new HouseholdError("Choose cpus and memoryMiB for the sideworker's VM: workspace_resources shows what is free");
      const resources = requestedResources({ cpus: input.cpus, memoryMiB: input.memoryMiB });
      assertWorkspaceCapacity(house, this.allocations(caller.house), resources);
      if (typeof input.cwd !== "string" || !input.cwd.startsWith("/") || /[\x00-\x1f]/.test(input.cwd) || input.cwd.length > 4096) throw new HouseholdError("cwd must be an absolute guest directory path");
      // Still there once its turn in the queue comes: a channel removed or closed meanwhile spawns nothing (checked
      // again at admission, after the worktree is made).
      const originGone = "The calling conversation is no longer available; spawn the sideworker again";
      if (!this.stillThere(caller, destination, house)) throw new HouseholdError(originGone);
      const requestedCwd = posix.normalize(input.cwd);
      if (typeof input.task !== "string" || !input.task.trim() || input.task.length > 32_000) throw new HouseholdError("task must contain 1–32000 characters");
      if (input.worktree !== undefined && typeof input.worktree !== "boolean") throw new HouseholdError("worktree must be true or false");
      const resolved = await this.deps.resolveDirectory(caller.house, caller.pet, requestedCwd);
      if (!resolved) throw new HouseholdError("cwd must resolve to an existing directory within the parent’s shared home; rootfs directories are not shared");
      // The parent's own instructions and skills are in its working directory, where a harness that reads the folders
      // above its own would take them on: whatever the harness, a worker starts outside it.
      const ownWorkspace = posix.join(parentHome, PET_WORKSPACE);
      const workspace = await this.deps.resolveDirectory(caller.house, caller.pet, ownWorkspace) ?? ownWorkspace;
      if (resolved === workspace || resolved.startsWith(`${workspace}/`)) {
        throw new HouseholdError(`cwd is inside your working directory ${ownWorkspace}, which holds your own instructions and skills: a sideworker started there would take them on. Keep the project elsewhere in your home, such as ${posix.join(parentHome, "projects", "<name>")}: tell your human before moving one, since your memory, schedules and scripts may name its path.`);
      }
      const name = input.name ?? `sw-${randomBytes(4).toString("hex")}`;
      if (!/^sw-[a-z0-9][a-z0-9-]{0,27}$/.test(name)) throw new HouseholdError("name must start with sw- and contain lowercase letters, digits and hyphens (31 characters maximum)");
      const key = `${caller.house}/${name}`;
      if (this.spawning.has(key)) throw new HouseholdError(`Sideworker ${name} is still starting: Household tells you when it is up and has its task. Do not spawn it again.`);
      if (house.pets.some(pet => pet.name === name) || this.worker(caller.house, name)) throw new HouseholdError("This worker name is in use by a running sideworker or a bot; close it first or choose another name");
      const taken = "This worker name is taken by a VM or an agent your human keeps, or one being deleted; choose another name";
      if (await this.deps.reserved?.(caller.house, name, caller.pet)) throw new HouseholdError(taken);
      // A name used before is fine for the bot that used it: its kept home gets a new session; its worktree and branch
      // are taken up again. Another bot's former worker home is never handed over, nor one whose bot is not known
      // (used before Household kept who used it).
      const reused = this.usedNames.has(key);
      const formerParent = this.usedBy[key];
      if (reused && formerParent !== caller.pet) throw new HouseholdError(formerParent === undefined
        ? `The name ${name} was used by an earlier sideworker whose bot is not known; choose another name`
        : `The name ${name} was used by ${formerParent}'s sideworker; choose another name`);
      // In a repository, by default, the worker gets its own checkout: its files, builds and bind-mounted data do not
      // meet its parent's (two VMs writing one database directory corrupt it). Outside one, it shares the directory.
      stillAsked();
      const worktree = input.worktree === false ? undefined : await this.deps.makeWorktree?.(caller.house, caller.pet, resolved, name);
      const worktreeCwd = worktree && await this.deps.resolveDirectory(caller.house, caller.pet, worktree.cwd);
      if (worktree && (!worktreeCwd || !(worktreeCwd === parentHome || worktreeCwd.startsWith(`${parentHome}/`)))) {
        throw new HouseholdError("The git worktree resolves outside the parent's shared home; keep the repository and .worktrees directory inside it, or use worktree: false.");
      }
      const cwd = worktreeCwd ?? resolved;
      // Spawned from the web chat, it has its own place there: every agent's is its own (`ownPlace`).
      const placement = destination.ownPlace ? "thread" : input.placement ?? "thread";
      const record: SideworkerRecord = { channel: destination.channel, originPlace: destination.origin, placement, place: placement === "same" ? destination.publicOrigin : petPlaceKey(name, parsePlaceKey(destination.publicOrigin)!.channel), house: caller.house, name, parent: caller.pet, parentHome, ...(input.profile === undefined ? {} : { profile: input.profile }), launch, cwd, ...(worktree ? { worktree: { branch: worktree.branch, base: worktree.base } } : {}), createdAt: this.now(), ...resources };
      // A home recorded as the former worker's gets a new session; with none recorded (gone with a deletion since)
      // there is no session to reset: the worker starts in a new home.
      if (reused && (formerHome !== undefined || !this.deps.homeOwner)) { stillAsked(); await this.deps.resetSession?.(caller.house, name, launch.agent, formerHome, stillAsked); }
      // Admitted on the reload queue (`admit`): no reload places anything between these checks and the record that
      // takes the name, and one under way has finished, its candidates placed (or not) by then.
      await (this.deps.admit ?? (job => job()))(async () => {
        if (await this.deps.reserved?.(caller.house, name, caller.pet)) throw new HouseholdError(taken);
        // The saved config as it is after that wait: from here to the record taking the name there is no await.
        const now = await this.deps.configured();
        const latest = now.houses.find(h => h.name === caller.house);
        if (!latest) throw new HouseholdError("Workspace was removed");
        if (this.deps.paused?.(latest, now) !== undefined) throw new HouseholdError(PAUSED);
        if (latest.pets.some(pet => pet.name === name) || this.worker(caller.house, name)) throw new HouseholdError("This worker name is in use by a running sideworker or a bot; close it first or choose another name");
        // Still the bot that asked, and active: one deleted (or put in another's place) meanwhile spawns nothing.
        stillAsked();
        // And still in the conversation it asked from, now that its worktree is made: none closed or dropped meanwhile.
        if (!this.stillThere(caller, destination, latest)) throw new HouseholdError(originGone);
        // Check and publish synchronously, with no await between: scouts see this allocation before any VM work starts.
        assertWorkspaceCapacity(latest, this.allocations(caller.house), resources);
        record.starting = { task: input.task, ...(reused ? { reused: true } : {}) };
        // Its record, then its own incarnation, bound to its bot's (what makes its home that bot's, whatever the name
        // is later), in one transaction.
        this.persist([...this.records, record], new Set(this.usedNames).add(key), { ...this.usedBy, [key]: caller.pet }, (agentId) => {
          const incarnation = this.deps.incarnate?.(caller.house, name, caller.pet);
          this.deps.registry.identify(agentId(record), { ...(incarnation ? { incarnation } : {}), ...(admittedUnder ? { parentIncarnation: admittedUnder } : {}) });
        });
        this.usedNames.add(key); this.usedBy[key] = caller.pet;
      });
      // The VM comes up in the background; its parent's place hears at once that it is starting (`begin`).
      this.resume(record, true);
      return structuredClone(record);
    });
  }
  /** Runs (or, after a restart, resumes) a worker's start in the background. */
  private resume(record: SideworkerRecord, announce: boolean, placed = false): void {
    const key = `${record.house}/${record.name}`;
    this.spawning.add(key);
    const started = this.begin({ house: record.house, pet: record.parent }, record, announce, placed);
    this.starts.set(key, started);
    void started.finally(() => { if (this.starts.get(key) === started) this.starts.delete(key); });
  }
  private async threadLink(worker: SideworkerRecord): Promise<PlaceLink | undefined> {
    return worker.placement === "same" ? undefined : this.deps.threadLink?.(structuredClone(worker)).catch(() => undefined);
  }
  /** Tells the parent, never throwing: the daemon may be stopping (its mailbox closed) as a start ends. */
  private tell(house: string, pet: string, text: string): void {
    try { this.deps.send(house, pet, text); } catch (error) {
      try { this.deps.log(`sideworker notice to ${house}/${pet} not delivered: ${error instanceof Error ? error.message : String(error)}`); } catch { /* stopping */ }
    }
  }
  /** Whether the worker cannot run now: its start waits, kept (logged once per try). */
  private held(house: string, name: string): boolean {
    if (!this.deps.held?.(house, name)) return false;
    this.deps.log(`sideworker ${house}/${name}: its start waits: its bot can't run right now (it goes on once it can)`);
    return true;
  }
  /**
   * The starts that wait for their worker to be placed again (`held`), resumed once a reload placed it: after every
   * reload, from that placement (no reload of their own). One running already, closing, still held, or not placed is
   * left as it is.
   */
  resumeStarts(): void {
    for (const worker of this.records) {
      if (!worker.starting || worker.closing || this.starts.has(`${worker.house}/${worker.name}`)) continue;
      if (this.deps.held?.(worker.house, worker.name) || !this.deps.placed?.(worker.house, worker.name)) continue;
      this.resume(worker, !worker.announcement, true);
    }
  }
  /** Settles once the worker's background start did (up with its task, or failed and rolled back). */
  started(house: string, name: string): Promise<void> { return this.starts.get(`${house}/${name}`) ?? Promise.resolve(); }
  /**
   * The worker's VM starts, its place is made and its harness gets ready; then it gets its task. Its parent is told
   * either way (an internal notice), and so is the person, on the announcement. One that did not come up is rolled
   * back: its VM goes, and its thread with it. Never rejects.
   */
  private async begin(caller: PetIdentity, record: SideworkerRecord, announce: boolean, placed = false): Promise<void> {
    const { house, name, worktree } = record;
    const { task, reused, restored } = record.starting!;
    // Restored from a backup while it was starting: its bot's place hears that its task goes again (Q9).
    if (restored) {
      await this.deps.announce?.(structuredClone(record), sideworkerRestored(record)).catch(() => undefined);
      if (this.records.includes(record)) {
        try { this.patch(record, { starting: { task, ...(reused ? { reused } : {}) } }); } catch { this.deps.log(`sideworker ${house}/${name}: its restored start could not be recorded`); }
      }
    }
    if (announce) {
      const announcement = await this.deps.announce?.(structuredClone(record), sideworkerStarting(record)).catch(() => undefined);
      if (announcement && this.records.includes(record)) {
        try { this.patch(record, { announcement }); } catch { this.deps.log(`sideworker ${house}/${name}: its spawn notice could not be recorded`); }
      }
    }
    try {
      try {
        // Placed by a reload already (`resumeStarts`): it goes on from that placement, with no reload of its own whose
        // failure could be taken for its own.
        if (!placed) await this.deps.reload();
        if (this.held(house, name)) return;
        await this.deps.ensurePlace?.(house, name);
        if (!await this.deps.ready(house, name)) throw new HouseholdError("Sideworker VM started, but its harness did not become ready");
        await this.deps.dispatch(caller, name, task, sideworkerTaskRef(record));
        this.patch(record, { starting: undefined });
        this.deps.releaseDelivery?.(house, name);
      } catch (error) {
        // Not a failure of its start: it cannot run now (its bot became unavailable meanwhile). It waits, kept.
        if (this.held(house, name)) return;
        // Its parent and the chat read this: a refusal's words, or a ref to the log for anything else.
        const reason = this.botErrors.text(error, { house, pet: record.parent, what: `the start of sideworker ${name}` });
        try { this.patch(record, { closing: true }); }
        catch {
          this.deps.log(`sideworker ${house}/${name} did not start: ${reason} (its close could not be recorded; close it again)`);
          this.tell(house, record.parent, `Household: sideworker ${name} did not start: ${reason}. Its close could not be recorded: retry sideworker_close. Its task was not given to it. This is an internal notice, not a message from your human.`);
          return;
        }
        this.closingNow.add(record);
        // Still this worker's record (a bot configured by hand under its name meanwhile is held back, never deleted).
        if (this.records.includes(record)) this.deps.discard?.(house, name, record.parent);
        const queued = this.deps.pendingMessages?.(house, name) ?? 0;
        const queueNotice = queued ? ` ${queued} queued message(s) remain undelivered and are kept for the next spawn with the same name.` : "";
        // Its thread may be there already (made on the reload): it goes with it, nothing was said in it. A name used
        // before has its earlier worker's thread, with its history: that one stays.
        const closed = this.deps.prepareClosedNotice?.(house, name, !reused);
        let pending = false;
        try {
          await this.deps.reload();
          if (this.deps.discarding?.(house, name)) throw new Error("its VM is not removed yet");
          await closed?.().catch(() => {});
          this.deps.dropped?.(house, name);
          this.persist(this.records.filter(item => item !== record));
          await this.released(house, name);
        } catch { pending = true; } finally { this.closingNow.delete(record); }
        this.deps.log(`sideworker ${house}/${name} did not start: ${reason}${pending ? " (cleanup pending)" : ""}`);
        if (record.announcement) await this.deps.rewrite?.(structuredClone(record), record.announcement, sideworkerFailed(record, reason)).catch(() => {});
        this.tell(house, record.parent, `Household: sideworker ${name} did not start: ${reason}. ${pending ? `Cleanup is pending for ${name}; retry sideworker_close.` : `Nothing of it is running; you may spawn it again (the same name is fine).`} Its task was not given to it.${queueNotice} This is an internal notice, not a message from your human.`);
        return;
      }
    } finally {
      this.spawning.delete(`${house}/${name}`);
    }
    this.deps.log(`sideworker ${house}/${name} spawned by ${caller.pet} in ${record.cwd}${worktree ? ` (worktree on ${worktree.branch} from ${worktree.base})` : ""}`);
    if (record.announcement && this.records.includes(record)) {
      const link = await this.threadLink(record);
      await this.deps.rewrite?.(structuredClone(record), record.announcement, sideworkerSpawned(record), link).catch(() => {});
    }
    this.tell(house, record.parent, `Household: sideworker ${name} is up and has your task. Coordinate with it using house_send; close it with sideworker_close when it is done. This is an internal notice, not a message from your human.`);
  }
  close(caller: PetIdentity, name: string) {
    const worker = this.worker(caller.house, name);
    if (!worker || worker.parent !== caller.pet) return Promise.reject(new HouseholdError("You may close only your own sideworkers"));
    if (this.spawning.has(`${caller.house}/${name}`)) return Promise.reject(new HouseholdError(`Sideworker ${name} is still starting: close it once Household told you it is up or did not start`));
    return this.closeForOwner(caller.house, name);
  }
  async closeForOwner(house: string, name: string): Promise<void> {
    // One still starting is closed once its start settled (it may have rolled back by itself).
    await this.started(house, name);
    return this.serial(async () => {
      const worker = this.worker(house, name);
      if (!worker) throw new HouseholdError("Unknown sideworker");
      const noticeKey = `${house}/${name}`;
      if (!this.closedNotices.has(noticeKey) && this.deps.prepareClosedNotice) this.closedNotices.set(noticeKey, this.deps.prepareClosedNotice(house, name, false));
      // Its thread stays: the button under its notice keeps opening it, so its address is taken while it runs.
      const link = worker.announcement ? await this.threadLink(worker) : undefined;
      this.patch(worker, { closing: true });
      this.closingNow.add(worker);
      try {
        // Still the same record (checked in this queue): its VM is the worker's, never a bot's that took the name.
        if (this.records.includes(worker)) this.deps.discard?.(house, name, worker.parent);
        await this.deps.reload();
        if (this.deps.discarding?.(house, name)) throw new HouseholdError(`Sideworker ${name}'s VM could not be removed yet (Household's log says why); it goes on a later reload by itself, or close it again`);
      } finally { this.closingNow.delete(worker); }
      this.deps.dropped?.(house, name);
      this.persist(this.records.filter(item => item !== worker));
      this.deps.log(`sideworker ${house}/${name} closed`);
      await this.released(house, name);
      const notice = this.closedNotices.get(noticeKey); this.closedNotices.delete(noticeKey);
      try { await notice?.(); } catch { this.deps.log(`sideworker ${house}/${name}: final notice could not be posted`); }
      if (worker.announcement) await this.deps.rewrite?.(structuredClone(worker), worker.announcement, sideworkerFinished(worker), link).catch(() => this.deps.log(`sideworker ${house}/${name}: its spawn notice was not updated`));
    });
  }
  /**
   * A reload deleted the worker's VM (a sideworker-role deletion: its own close, or the owner's removal of its bot or
   * workspace, confirmed): its record goes whatever state it is in, live or closing, so it can never be placed again.
   * Its bot is told when it was not its own close, and its notices say it finished (by the close under way here, if one
   * is). The record's removal is written before this returns; a failed write throws, the record as it was.
   */
  vmDeleted(house: string, name: string): void {
    // What the store holds decides: a record there is retired even if memory lost it (a write that failed after memory
    // changed, by an older Household); only when neither has one is there nothing to retire.
    const stored = this.deps.registry.list("sideworker").some(item => item.house === house && item.name === name);
    const worker = this.worker(house, name);
    if (!worker && !stored) return;
    const live = !worker?.closing;
    // Written before it is taken: a failed write throws with the record as it was (the caller keeps the deletion asked).
    this.persist(this.records.filter(item => item !== worker && !(item.house === house && item.name === name)));
    this.spawning.delete(`${house}/${name}`);
    if (!worker) { this.deps.log(`sideworker ${house}/${name}: its record retired from the store (its VM was deleted)`); return; }
    if (this.closingNow.has(worker)) return; // its close under way says the rest
    this.deps.log(`sideworker ${house}/${name} closed: its VM was deleted${live ? " (your human removed it)" : " on a later reload"}`);
    // Its bot may be gone too (the same removal): then there is no one to tell, and that is no failure.
    if (live) try { this.deps.send(house, worker.parent, `Household: your sideworker ${name} was removed by your human: its VM was deleted. Its worktree and branch in your home stay. This is an internal notice, not a message from your human.`); } catch { /* no one to tell */ }
    void (async () => {
      const noticeKey = `${house}/${name}`;
      const notice = this.closedNotices.get(noticeKey); this.closedNotices.delete(noticeKey);
      await notice?.().catch(() => {});
      if (worker.announcement) await this.deps.rewrite?.(structuredClone(worker), worker.announcement, sideworkerFinished(worker)).catch(() => {});
      await this.released(house, name);
    })();
  }
  humanMessage(house: string, name: string) {
    const worker = this.worker(house, name);
    if (worker) this.deps.send(house, worker.parent, `Household: Your human sent a message directly to sideworker ${name} in its thread. Coordinate with it using house_send if needed.`);
  }
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const worker of [...this.records]) {
        if (worker.closing) continue;
        const idle = await this.deps.isIdle(worker.house, worker.name).catch(() => false);
        if (!this.records.includes(worker)) continue;
        const now = this.now();
        if (!idle) { if (worker.idleSince !== undefined || worker.remindedAt !== undefined) this.patch(worker, { idleSince: undefined, remindedAt: undefined }); continue; }
        if (worker.idleSince === undefined) this.patch(worker, { idleSince: now });
        const idleSince = worker.idleSince ?? now;
        if (now - (worker.remindedAt ?? idleSince) < SIDEWORKER_IDLE_MS) continue;
        this.patch(worker, { remindedAt: now });
        this.deps.send(worker.house, worker.parent, `Household: Your sideworker ${worker.name} has been idle for ${Math.floor((now - idleSince) / 60_000)} minutes. If you no longer need it, close it with sideworker_close. This is an internal reminder, not a message from your human.`);
        this.deps.log(`sideworker ${worker.house}/${worker.name}: idle reminder sent to ${worker.parent}`);
      }
    } finally { this.ticking = false; }
  }
  /** Resumes the starts a restart cut off (their VMs come back with the config), then checks idle workers every minute. */
  start() {
    for (const worker of this.records) if (worker.starting && !worker.closing && !this.starts.has(`${worker.house}/${worker.name}`)) this.resume(worker, !worker.announcement);
    this.timer = setInterval(() => { void this.tick().catch(error => this.deps.log(`sideworker idle check failed: ${(error as Error).message}`)); }, 60_000); }
  stop() { clearInterval(this.timer); }
}

/** Internal channel/notice handles stay on the host; tools return the public destination. */
function publicWorker({ channel: _channel, originPlace: _origin, announcement: _notice, starting: _starting, ...worker }: SideworkerRecord) { return worker; }

export function sideworkerTools(workers: Sideworkers): McpTool<PetIdentity>[] {
  return [
    { name: "workspace_resources", description: "Inspect this workspace's CPU/RAM budget, permanent bot reservations, active/pending sideworker and scout allocations and free capacity. These are VM maxima, not measured utilization. Choose cpus and memoryMiB for scout_spawn or sideworker_spawn within available capacity; close sideworkers when finished. No count limit.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, async call(caller) { return JSON.stringify(await workers.resources(caller)); } },
    { name: "sideworker_spawn", description: "Start a sideworker in a separate VM with shared project files. Choose a workspace-approved profile from sideworker_profiles for its harness/key/model/mode, or omit profile to inherit your own settings. Settings are captured at spawn. It has its own clean session; place selects its destination, placement chooses a dedicated thread or an existing shared place. It inherits your Household memory, and no scheduled tasks. Its cwd must resolve to an existing directory inside your shared home and outside your working directory ~/work (your own instructions and skills are there); fresh rootfs and private harness home are separate. In a git repository it gets its own worktree by default (repository/.worktrees/<name>, branch sideworker/<name> from your HEAD, or that worktree/branch as left when the name was used before; your uncommitted changes are not in it): merge its branch when it is done. Pass worktree: false to share your live directory instead; then never let both of you bind-mount the same data directory into containers. It returns at once with status starting: its VM comes up in the background, and Household tells you when it is up and has the task (or why it did not start). A name used before may be used again: a fresh session, the same worktree and branch. You manage it with house_send and sideworker_close. Size its VM yourself: call workspace_resources first and choose cpus and memoryMiB for the job, within the shared available budget (required).",
      inputSchema: { type: "object", additionalProperties: false, required: ["cwd", "task", "cpus", "memoryMiB"], properties: { cpus: { type: "integer", minimum: 1, maximum: 1024, description: "vCPUs for its VM" }, memoryMiB: { type: "integer", minimum: 512, multipleOf: 128, description: "Memory for its VM, MiB" }, place: { type: "string", description: "Parent place.id from header or places; defaults to the current request place" }, placement: { type: "string", enum: ["same", "thread"], description: "thread (default): dedicated place; same: share the selected place" }, profile: { type: "string", description: "Optional workspace profile name from sideworker_profiles; omitted inherits your harness/key/model/mode" }, cwd: { type: "string" }, task: { type: "string", maxLength: 32000 }, name: { type: "string", description: "Optional sw-prefixed lowercase name, e.g. sw-tests" }, worktree: { type: "boolean", description: "In a git repository: its own worktree (default true) or your shared live directory (false)" } } },
      async call(caller, args, signal) { return JSON.stringify({ ...publicWorker(await workers.spawn(caller, args as Parameters<Sideworkers["spawn"]>[1], signal)), status: "starting", note: "Its VM is starting in the background (often a few minutes). Household tells you in an internal notice when it is up and has the task, or why it did not start; your human sees its progress in a card. Do not spawn it again meanwhile." }); } },
    { name: "sideworker_profiles", description: "List workspace-approved sideworker profiles and your inherited defaults: adapter, model, effort, permission mode and credential reference name only. Pass a profile name to sideworker_spawn, or omit profile to use inherited settings.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async call(caller) { return JSON.stringify(await workers.profiles(caller)); } },
    { name: "sideworkers", description: "List the workspace's active or closing sideworkers, their parent bots, working directories and observed idle times.", inputSchema: { type: "object", additionalProperties: false, properties: {} },
      async call(caller) { return JSON.stringify(workers.list(caller.house).map(publicWorker)); } },
    { name: "sideworker_close", description: "Stop and remove one of your sideworker VMs. Shared project files, its worktree and branch remain; the worker's private home is retained for inspection. Ends its session immediately; its chat thread stays with its history.",
      inputSchema: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string" } } },
      async call(caller, args) { if (typeof args.name !== "string") throw new HouseholdError("name must be a string"); await workers.close(caller, args.name); return JSON.stringify({ closed: args.name }); } },
  ];
}
