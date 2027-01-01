import { findHouse, type Household } from "./household";

/**
 * A part of the config that a save replaces whole (a volume, a workspace's budget, its features): how to find it in a
 * household, and what it is in the owner's words. A page or a command shows its revision (`ConfigStore.partRevision`
 * of what `of` finds) beside it and sends it back with the save; the save is refused when the part holds anything else
 * by then (`ConfigStore`'s `seen`), so a stale view never writes over a change made since (a bot removed from a volume
 * given back by an old form).
 */
export interface ConfigPart {
  of(household: Household): unknown;
  /** What it is, in the owner's words, as a sentence goes on after it ("volume 'photos'"). */
  what: string;
}

const inHouse = (house: string, what: string, pick: (found: NonNullable<ReturnType<typeof findHouse>>) => unknown): ConfigPart => ({
  of: (household) => { const found = findHouse(household, house); return found && pick(found); },
  what,
});

/** The parts of a workspace that a save replaces whole, each as the config holds it (nothing filled in). */
export const configParts = {
  volume: (house: string, name: string) => inHouse(house, `volume '${name}'`, (found) => found.volumes?.find((volume) => volume.name === name)),
  resources: (house: string) => inHouse(house, `the budget of workspace '${house}'`, (found) => found.resources),
  sideworkerProfiles: (house: string) => inHouse(house, `the sideworker profiles of workspace '${house}'`, (found) => found.sideworkerProfiles),
  features: (house: string) => inHouse(house, `the features of workspace '${house}'`, (found) => ({ features: found.features, preview: found.preview })),
  scoutLimits: (house: string) => inHouse(house, `the scout size of workspace '${house}'`, (found) => found.scoutLimits),
  scoutAgent: (house: string) => inHouse(house, `the scout harness of workspace '${house}'`, (found) => found.scoutAgent),
  inbox: (house: string, name: string) => inHouse(house, `inbox '${name}'`, (found) => found.inboxes?.find((inbox) => inbox.name === name)),
} satisfies Record<string, (...names: string[]) => ConfigPart>;
