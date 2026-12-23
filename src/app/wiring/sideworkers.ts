import type { Exec } from "../../core/agent";
import type { Chat } from "../chat";
import type { DaemonDeps } from "../daemon";
import type { Deletions, activity } from "../deletions";
import type { Delivery } from "../delivery";
import type { HomeAccess } from "../homes";
import type { HouseMessages } from "../house-messages";
import type { PlacedPet, UnplacedPet } from "../agents";
import type { BotErrors } from "../bot-errors";
import { placementOf } from "../../core/agent-profile";
import { makeWorktree } from "../sideworker-workspace";
import { Sideworkers, type SideworkerDeps } from "../sideworkers";

/** What the daemon gives its sideworkers: its own services, and its state read as it is at each use. */
export interface SideworkerWiring {
  deps: Pick<DaemonDeps, "records" | "agents" | "pets" | "config" | "events" | "messages">;
  allocations: SideworkerDeps["allocations"];
  paused: NonNullable<SideworkerDeps["paused"]>;
  frozen: NonNullable<SideworkerDeps["frozen"]>;
  /** Whether a backup holds what a worker of the bot would write (app/backup-holds.ts `blocksSpawn`). */
  backupHeld?: SideworkerDeps["backupHeld"];
  homeAccess: Pick<HomeAccess, "ownedBy">;
  deletions: Pick<Deletions, "has" | "all">;
  active: ReturnType<typeof activity>;
  botErrors: BotErrors;
  /** The daemon's reload queue (`enqueue`). */
  enqueue: <T>(job: () => Promise<T>) => Promise<T>;
  /** A reload of the config as written (`applyConfig`). */
  reload: () => Promise<unknown>;
  /** A helper's own end asks to delete its VM (the daemon's `discardVm`). */
  discardVm: (house: string, pet: string, reason: "sideworker", placement: string, parent: string) => void;
  /** Whether a home is there under the name (one not to be taken). Throws when that cannot be read. */
  homeExists: (house: string, name: string) => Promise<boolean>;
  /** The agents placed now, and those of the config that cannot run now: read at each use, never kept. */
  placed: () => readonly PlacedPet[];
  unavailable: () => readonly UnplacedPet[];
  /** Made after the sideworkers: asked for only once in use. */
  chat: () => Pick<Chat, "spawnPlace" | "prepareSideworkerCloseNotice" | "announce" | "placeLink" | "rewrite" | "ensurePlace">;
  houseMessages: () => Pick<HouseMessages, "send">;
  delivery: () => Pick<Delivery, "retry" | "send">;
}

/**
 * The sideworkers, wired to the daemon, and their recovery at the start: a record whose incarnation is not live (a
 * crash between its retirement and its record dropped) goes, its VM, if any, asked to be deleted; a live sideworker
 * incarnation with no record, no VM and no deletion in force (a crash the other way round) is retired. Only with the
 * VMs listed (the daemon's to say when).
 */
export function wireSideworkers(wiring: SideworkerWiring): { sideworkers: Sideworkers; recover: () => void } {
  const { deps: { records, agents, pets, config, events, messages }, homeAccess, deletions, active, botErrors: botError, discardVm, placed, unavailable, chat, houseMessages, delivery } = wiring;
  const sideworkers = new Sideworkers({
    allocations: wiring.allocations, registry: records.agentRecords, store: records, agents, paused: wiring.paused, frozen: wiring.frozen, ...(wiring.backupHeld ? { backupHeld: wiring.backupHeld } : {}), place: (house, pet, place) => chat().spawnPlace(house, pet, place), prepareClosedNotice: (house, name, remove) => chat().prepareSideworkerCloseNotice(house, name, "Sideworker", remove),
    // In its parent's place: it is starting; then that it is up (with a button to its own thread), or why not; once closed, that it is finished.
    announce: (worker, text) => chat().announce(worker.house, worker.parent, text, undefined, worker.originPlace),
    threadLink: worker => chat().placeLink(worker.house, worker.name, worker.announcement?.place ?? worker.originPlace),
    rewrite: (worker, notice, text, link) => chat().rewrite(worker.house, notice, text, undefined, link),
    // Under that home's lock, while it is still the one the spawn was asked with (D-39): never one taken since.
    resetSession: (house, name, agent, owner, stillAsked) => homeAccess.ownedBy(house, name, owner).run(async (volume) => {
      const adapter = agents.get(agent);
      // Under the home's lock, after its wait: the spawn still stands; and the runtime asks again right before the
      // pointer moves, after its own awaits (its commit guard).
      stillAsked?.();
      if (adapter) await pets.resetSession(volume, adapter, () => { stillAsked?.(); return true; });
    }),
    homeOwner: (house, name) => records.incarnations.owner(house, name),
    configured: () => config.load(), reload: () => wiring.reload(),
    discard: (house, name, parent) => discardVm(house, name, "sideworker", placementOf({ role: "sideworker", parent }), parent),
    discarding: (house, name) => deletions.has(house, name),
    // Placed still (a bot gone from the YAML until the reload), a VM of this Household in the live inventory, or a
    // deletion: the name is not free. An inventory that cannot be read: it is taken.
    admit: (job) => wiring.enqueue(job),
    dropped: (house, name) => {
      if (deletions.has(house, name)) return; // its deletion retires it, once its VM is gone
      const live = records.incarnations.current(house, name);
      if (live?.role === "sideworker") records.incarnations.retire(live.id);
    },
    parentIdentity: (house, pet) => (active.name(house, pet) ? records.incarnations.current(house, pet)?.id : undefined),
    incarnate: (house, name, parent) => {
      const own = records.incarnations.ensure(house, name, "sideworker", records.incarnations.current(house, parent)?.id);
      if (own) records.incarnations.claim(house, name, own.id); // its private home is its own, bound to its bot's
      return own?.id;
    },
    // ...and a name with a live or dormant incarnation of any agent's, or any deletion recorded (one name, one owner at
    // a time), or a home under it not to be taken: one with no owner recorded, or a former agent's that was not this
    // bot's sideworker (its own former worker's home it takes up again).
    reserved: async (house, name, parent) => {
      try { await pets.refreshResources(); } catch { return true; }
      if (placed().some((pet) => pet.house === house && pet.pet === name) || pets.vmOf(house, name) !== undefined || deletions.all().some((intent) => intent.house === house && intent.pet === name) || records.incarnations.held(house, name) !== undefined) return true;
      const owner = records.incarnations.owner(house, name);
      const former = owner === undefined ? undefined : records.incarnations.byId(owner);
      if (former && former.role === "sideworker" && former.parent !== undefined && former.parent === records.incarnations.current(house, parent)?.id) return false;
      try { return await wiring.homeExists(house, name); } catch { return true; }
    },
    ensurePlace: (house, pet) => chat().ensurePlace(house, pet),
    resolveDirectory: async (house, pet, cwd) => {
      const current = placed().find(item => item.house === house && item.pet === pet);
      if (!current) return;
      const result = await pets.exec(house, pet)(["realpath", "-e", "--", cwd]);
      const path = result.output.trim(), home = current.agent.home;
      if (!result.ok || /[\x00-\x1f]/.test(path) || !(path === home || path.startsWith(`${home}/`))) return;
      return (await pets.exec(house, pet)(["test", "-d", path])).ok ? path : undefined;
    },
    // In the parent's VM, as its user: the repository's hooks and filters never run on the host. A big checkout takes time.
    makeWorktree: (house, parent, cwd, name) => makeWorktree(pets.exec(house, parent, 120_000), cwd, name,
      (output) => botError.report(new Error(output), { house, pet: parent, what: `the git worktree of sideworker ${name}` })),
    ready: async (house, pet) => {
      const current = placed().find(item => item.house === house && item.pet === pet);
      // A frozen VM (a backup's copy) is not judged: not ready yet, asked again.
      return !!current && (await current.agent.isReady(frozenAsError(pets.exec(house, pet)), current.mode).catch(unlessFrozen({ ready: false }))).ready;
    },
    // It, or its bot, cannot run now: its start waits for the reload that places it again, never rolled back.
    held: (house, pet) => unavailable().some((item) => item.house === house && item.pet === pet),
    placed: (house, pet) => placed().some((item) => item.house === house && item.pet === pet),
    dispatch: (caller, to, task, ref) => houseMessages().send(caller, to, task, ref),
    releaseDelivery: (house, pet) => delivery().retry(house, pet),
    pendingMessages: (house, pet) => messages.unfinished(house, pet).filter(message => message.status === "received").length,
    isIdle: async (house, pet) => {
      const current = placed().find(item => item.house === house && item.pet === pet && item.enabled !== false);
      return current?.agent.isIdle ? current.agent.isIdle(frozenAsError(pets.exec(house, pet))).catch(unlessFrozen(false)) : false;
    },
    // To a bot placed now only: one not placed (gone, or being replaced by a reload) has no mailbox to take it.
    send: (house, pet, text) => {
      if (placed().some(item => item.house === house && item.pet === pet)) delivery().send(house, pet, { origin: "internal", text });
      else events.info(`bot ${house}/${pet}: not placed now, so not told: ${text.slice(0, 120)}`);
    },
    log: text => events.info(text),
    botErrors: botError,
  });
  const recover = () => {
    for (const worker of sideworkers.dropUnidentified((house, name) => records.incarnations.current(house, name)?.role === "sideworker")) {
      events.info(`sideworker ${worker.house}/${worker.name}: its record had no identity left (cut off as it was dropped), so it is dropped now`);
      discardVm(worker.house, worker.name, "sideworker", placementOf({ role: "sideworker", parent: worker.parent }), worker.parent);
    }
    for (const worker of records.incarnations.liveOf("sideworker")) {
      if (sideworkers.worker(worker.house, worker.name) || pets.vmOf(worker.house, worker.name) || deletions.has(worker.house, worker.name)) continue;
      records.incarnations.retire(worker.id);
    }
  };
  return { sideworkers, recover };
}

/** What a command into a VM frozen for a backup fails with (`frozenAsError`): no verdict is drawn from its silence. */
export class FrozenForBackup extends Error {}
/** `exec`, where a command into a VM frozen for a backup fails outright (`FrozenForBackup`). */
export const frozenAsError = (exec: Exec): Exec => async (...args) => {
  const result = await exec(...args);
  if (result.frozen) throw new FrozenForBackup("its VM is paused for a backup");
  return result;
};
/** A verdict asked of a frozen VM: `fallback` (asked again later); any other failure as it was. */
export const unlessFrozen = <T>(fallback: T) => (error: unknown): T => { if (error instanceof FrozenForBackup) return fallback; throw error; };
