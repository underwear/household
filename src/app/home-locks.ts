import type { PetInstructions } from "../infra/pet-instructions";
import type { PetSkills } from "../infra/house-skills";
import type { HomeVolume } from "../core/names";
import type { HomeAccess } from "./homes";

/**
 * One lock per bot home (by workspace and bot): the admin's edits of a home (its instructions, its skills) and a
 * deletion's moving of it take turns, so none of them writes into a home that is being moved, or after it went.
 */
export class HomeLocks {
  private readonly tails = new Map<string, Promise<void>>();

  /** Runs `work` alone for the bot's home, after whatever holds it now. */
  async run<T>(house: string, pet: string, work: () => Promise<T>): Promise<T> {
    const key = `${house}/${pet}`;
    const before = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = before.then(() => new Promise<void>((resolve) => { release = resolve; }));
    this.tails.set(key, tail);
    await before;
    try { return await work(); } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

/**
 * The admin's access to bots' homes (instructions, skills), through a handle each (`HomeAccess`): the bot's incarnation
 * taken as the route resolves its target, before anything else of the request is read, and checked again under the
 * home's lock (`check` first: the bot still in the config): a request that got past the routes' own checks before a
 * deletion began is held back until it is done, then refused, never writing into a home that went, nor into a
 * replacement's, nor making one again for a bot that is gone.
 */
export function guardedHomes(access: Pick<HomeAccess, "capture">, check: (house: string, pet: string) => Promise<void>, instructions: Pick<PetInstructions, "read" | "write">, skills: Pick<PetSkills, "at">) {
  const admitted = (house: string, pet: string) => {
    const handle = access.capture(house, pet);
    return <T>(work: (volume: HomeVolume) => Promise<T>) => handle.run(async (volume) => { await check(house, pet); return work(volume); });
  };
  return {
    instructions: {
      at: (house: string, pet: string) => {
        const guarded = admitted(house, pet);
        type Rest<F> = F extends (volume: HomeVolume, ...rest: infer R) => unknown ? R : never;
        return {
          read: (...rest: Rest<PetInstructions["read"]>) => guarded((volume) => instructions.read(volume, ...rest)),
          write: (...rest: Rest<PetInstructions["write"]>) => guarded((volume) => instructions.write(volume, ...rest)),
        };
      },
    },
    skills: {
      at: (house: string, pet: string, target: string) => {
        const guarded = admitted(house, pet);
        return {
          list: () => guarded(async (volume) => skills.at(volume, target).list()),
          read: (path: string) => guarded(async (volume) => skills.at(volume, target).read(path)),
          write: (path: string, content: string, revision: string | null) => guarded(async (volume) => skills.at(volume, target).write(path, content, revision)),
          delete: (path: string, revision: string) => guarded(async (volume) => skills.at(volume, target).delete(path, revision)),
        };
      },
    },
  };
}

/** A bot's instructions as the admin's routes reach them: resolved for one bot (`at`), its incarnation captured then. */
export type HomeInstructions = ReturnType<typeof guardedHomes>["instructions"];
/** A bot's skills as the admin's routes reach them: resolved for one bot (`at`), its incarnation captured then. */
export type HomeSkills = ReturnType<typeof guardedHomes>["skills"];
