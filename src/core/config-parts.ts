import { findHouse, type Household } from "./household";

/**
 * A part of the config that a save replaces whole (a volume, a workspace's budget, its features): how to find it in a
 * household, and what it is in the owner's words. A page or a command shows its revision (`ConfigStore.partRevision`
 * of what `of` finds) beside it and sends it back with the save; the save is refused when the part holds anything else
 * by then (`ConfigStore`'s `seen`), so a stale view never writes over a change made since (a bot removed from a volume
 * given back by an old form).
 */
export interface ConfigPart {
  /**
   * Which part it is: its kind, its workspace and its item's name. Its revision is of this and what it holds together,
   * so the same value in two parts (an inbox password in two workspaces) never shows as the same revision.
   */
  id: readonly string[];
  of(household: Household): unknown;
  /** What it is, in the owner's words, as a sentence goes on after it ("volume 'photos'"). */
  what: string;
}

const inHouse = (id: readonly string[], what: string, pick: (found: NonNullable<ReturnType<typeof findHouse>>) => unknown): ConfigPart => ({
  id,
  of: (household) => { const found = findHouse(household, id[1]!); return found && pick(found); },
  what,
});

/** The parts of a workspace that a save replaces whole, each as the config holds it (nothing filled in). */
export const configParts = {
  volume: (house: string, name: string) => inHouse(["volume", house, name], `volume '${name}'`, (found) => found.volumes?.find((volume) => volume.name === name)),
  resources: (house: string) => inHouse(["resources", house], `the budget of workspace '${house}'`, (found) => found.resources),
  sideworkerProfiles: (house: string) => inHouse(["sideworkerProfiles", house], `the sideworker profiles of workspace '${house}'`, (found) => found.sideworkerProfiles),
  features: (house: string) => inHouse(["features", house], `the features of workspace '${house}'`, (found) => ({ features: found.features, preview: found.preview })),
  scoutLimits: (house: string) => inHouse(["scoutLimits", house], `the scout size of workspace '${house}'`, (found) => found.scoutLimits),
  scoutAgent: (house: string) => inHouse(["scoutAgent", house], `the scout harness of workspace '${house}'`, (found) => found.scoutAgent),
  /** A plugin's settings as household.yaml has them (`plugins.<id>.settings`), its switch apart. */
  pluginSettings: (plugin: string): ConfigPart => ({
    id: ["pluginSettings", plugin],
    of: (household) => {
      const section = household.plugins?.[plugin];
      return section && typeof section === "object" && !Array.isArray(section) ? (section as { settings?: unknown }).settings : undefined;
    },
    what: `the settings of plugin '${plugin}'`,
  }),
  inbox: (house: string, name: string) => inHouse(["inbox", house, name], `inbox '${name}'`, (found) => found.inboxes?.find((inbox) => inbox.name === name)),
} satisfies Record<string, (...names: string[]) => ConfigPart>;
