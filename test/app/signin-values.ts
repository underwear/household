import type { PlacedPet } from "../../src/app/agents";
import { keeperSource } from "../../src/app/credential-sources";
import type { PetKeys } from "../../src/app/gateway";
import { SourceValues, type SourceValuesDeps } from "../../src/app/source-values";
import type { Keeper } from "../../src/core/credential-source";
import type { House } from "../../src/core/household";
import type { AgentKey } from "../../src/core/keys";

/*
 * The sign-ins' keys through `SourceValues`, as the daemon drives them (p6-design.md §4.3): keepers by source id, each a
 * key source (`keeperSource`); one reload's prepare, its snapshot, then its commit or cancel. What the tests of the old
 * `SubscriptionKeys` drive, ported.
 */

/** `SourceValues` with key sources only: `keepers` by source id; `log` hears its lines (a key's at error). */
export function signinValues(directory: string, keepers: ReadonlyMap<string, Keeper>, options: { log?: (text: string) => void; changed?: SourceValuesDeps["changed"]; seen?: SourceValuesDeps["seen"]; whose?: (id: string) => string } = {}): SourceValues {
  const log = options.log ?? (() => {});
  return new SourceValues({
    directory, sources: () => [], mark: () => {},
    log: { info: log, warn: log, error: log },
    keySources: [...keepers].map(([id, keeper]) => keeperSource(id, keeper, options.whose?.(id) ?? `credential source ${id}`)),
    ...(options.changed ? { changed: options.changed } : {}),
    ...(options.seen ? { seen: options.seen } : {}),
  });
}

/** One reload's staging of the keys `placed` bots run on: its snapshot, its credentials, then commit (the gateway has them) or cancel. */
export async function stageSignins(values: SourceValues, placed: readonly PlacedPet[], keys: readonly AgentKey[], houses: readonly Pick<House, "name" | "secrets">[] = []) {
  const stage = values.prepare(houses, undefined, undefined, { placed, keys });
  const { tokens, credentials } = await stage.signins;
  return {
    tokens,
    credentials,
    commit: (published: PetKeys = { pets: [], secrets: {} }) => stage.commit(published),
    cancel: () => stage.cancel(),
  };
}

/** Lets what settles a promise (a renewal's end) run. */
export const tick = () => Bun.sleep(0);
