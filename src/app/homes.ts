import { basename, dirname, join } from "node:path";
import { petVolume, type HomeVolume } from "../core/names";
import { PetInboxFiles } from "../infra/pet-inbox";
import { restoreStages, settleRestoreStages } from "../infra/home-storage";
import { NotFoundError } from "../infra/config-store";
import type { HomeLocks } from "./home-locks";

/**
 * The one module that names bots' home folders (scripts/check-repo-rules.ts, rule home-paths): nothing else builds a
 * home's path or volume name. Whatever writes into a bot's home does so through a handle (`HomeAccess`), bound to the
 * bot's incarnation as the operation began: async work for a bot never writes, by its name, into another bot's home.
 */

/** The folder of every bot's home, in Household's state. */
export const homesRoot = (paths: { stateDir: string }) => join(paths.stateDir, "homes");

/** What a restore cut off left half-extracted beside the homes (a stage of `HostHomeStorage`), with its size. */
export const homeRestoresLeft = (stateDir: string) => restoreStages(homesRoot({ stateDir }));

/** Settles those (`settleRestoreStages`): only where no restore runs (app/backup-guard.ts). */
export const settleHomeRestores = (stateDir: string, mayPutBack?: (volume: string, restore: string | undefined) => boolean) => settleRestoreStages(homesRoot({ stateDir }), mayPutBack);

/** The folder of a bot's home, to read it whole (a backup's copy, app/backup-holds.ts); never to write into. */
export const homeFolderToRead = (paths: { stateDir: string }, house: string, pet: string) => join(homesRoot(paths), petVolume(house, pet));

/** The name of a bot's home (its folder under `homesRoot`, the volume its VM mounts). For writing, take a handle. */
export const homeVolume = (house: string, pet: string) => petVolume(house, pet);

/**
 * A bot's home to write into as the reload places it, on the reload queue (its identity checked by that placement):
 * the one writer that takes a home without a handle (pet-plane's instruction files).
 */
export const placementHome = (house: string, pet: string) => petVolume(house, pet) as HomeVolume;

/** A scout run's inbox, in its run's own storage (no bot's home: the run's id is never reused): from the run's placement. */
export const scoutInbox = (run: { homePath: string }) => ({ files: new PetInboxFiles(dirname(run.homePath)), volume: basename(run.homePath) as HomeVolume });

/** A bot's home as an operation found it at its entry: only that incarnation's, while it is active and owns it. */
export interface HomeHandle {
  readonly house: string;
  readonly pet: string;
  /** The incarnation the operation began for (none: the bot had none then). */
  readonly incarnation: string | undefined;
  /**
   * Runs `work` on the home under its lock, once the incarnation is checked again there: still the name's, active,
   * and the home's owner. Otherwise it fails (404 for one gone), and nothing is written.
   */
  run<T>(work: (volume: HomeVolume) => Promise<T>): Promise<T>;
}

export class HomeAccess {
  constructor(
    private readonly locks: Pick<HomeLocks, "run">,
    /** The name's live incarnation now. */
    private readonly identify: (house: string, pet: string) => string | undefined,
    /** Throws unless `incarnation` is the name's now, active, and may write into the home (checked under its lock). */
    private readonly admit: (house: string, pet: string, incarnation: string | undefined) => Promise<void>,
    /** The incarnation the home under the name is recorded as owned by. */
    private readonly ownerOf: (house: string, name: string) => string | undefined = () => undefined,
  ) {}

  /**
   * A home no live agent has (a bot's former worker's, kept for it), bound to its recorded owner as an operation
   * began: `run` only while that is still its owner (checked under its lock), else nothing is written.
   */
  ownedBy(house: string, name: string, owner: string | undefined): Pick<HomeHandle, "run"> {
    const volume = petVolume(house, name) as HomeVolume;
    return {
      run: (work) => this.locks.run(house, name, async () => {
        if (owner === undefined || this.ownerOf(house, name) !== owner) throw new NotFoundError(`the home under the name ${name} is no longer the one it was: nothing was written`);
        return work(volume);
      }),
    };
  }

  /** The bot's home bound to its incarnation now: take it at the operation's entry, before any wait. */
  capture(house: string, pet: string): HomeHandle { return this.bound(house, pet, this.identify(house, pet)); }

  /**
   * How a connector saves a file into its caller's inbox (mail, Google, Slack, WhatsApp share it): into the home of the
   * incarnation the tool call came in for (`PetIdentity.incarnation`), never of one made under the name since.
   */
  inboxSaver(files: { save(volume: HomeVolume, day: string, name: string, bytes: Uint8Array): Promise<string> }) {
    return (caller: { house: string; pet: string; incarnation?: string }, name: string, bytes: Uint8Array): Promise<string> =>
      this.bound(caller.house, caller.pet, caller.incarnation).run((volume) => files.save(volume, new Date().toISOString().slice(0, 10), name, bytes));
  }

  /** How a connector reads a file the caller sends from its home: only from the home of the incarnation the call came in for. */
  outboxReader(files: { read(volume: HomeVolume, path: string, max: number): Promise<Uint8Array> }) {
    return (caller: { house: string; pet: string; incarnation?: string }, path: string, max: number): Promise<Uint8Array> =>
      this.bound(caller.house, caller.pet, caller.incarnation).run((volume) => files.read(volume, path, max));
  }

  /** The bot's home bound to the incarnation an operation began for (a tool call's, captured as it came in). */
  bound(house: string, pet: string, incarnation: string | undefined): HomeHandle {
    const volume = petVolume(house, pet) as HomeVolume;
    return {
      house, pet, incarnation,
      run: (work) => this.locks.run(house, pet, async () => {
        await this.admit(house, pet, incarnation);
        return work(volume);
      }),
    };
  }
}

/** Fails as `HomeHandle.run` does for an incarnation that is not the name's any more. */
export const homeGone = () => new NotFoundError("bot not found: it was deleted since this was asked");
