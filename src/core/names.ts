import type { z } from "zod";
import { HouseholdError } from "./errors";

/** House, key and agent names use the original DNS-safe alphabet. */
export const NAME_PATTERN = /^[a-z][a-z0-9-]{0,30}$/;

/** Pet identifiers also allow underscores in container, home and routing names. */
export const PET_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,30}$/;
export const PET_NAME_HINT = "a–z, 0–9, _ and -; starts with a letter, up to 31.";

/**
 * The mark of every household.yaml field that names a bot (a reference to one, not its own entry): a bot's deletion
 * clears each one (`ConfigStore.removePet`), and test/infra/bot-references.test.ts walks the schema for them, so a new
 * field that names bots is marked here or fails it.
 */
export const BOT_REFERENCE = "household: names a bot";
export const botReference = <T extends z.ZodType>(schema: T): T => schema.describe(BOT_REFERENCE);

/**
 * A name read from a part of household.yaml this build does not read (a kind, a platform, a provider, a feature it does
 * not have), as it may be said: itself when it is a plain name, else that it is not one (it may be anything: a value
 * pasted in the wrong field, a line break), so what is said of it reaches logs and warnings as it is.
 */
export const shownName = (name: string, what: string) => (/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,63}$/.test(name) ? name : `(a ${what} that is not a plain name)`);

export function assertPetName(name: string): void {
  if (!PET_NAME_PATTERN.test(name)) {
    throw new HouseholdError(`invalid bot name '${name}': ${PET_NAME_HINT}`);
  }
}

export function assertName(what: string, name: string): void {
  if (!NAME_PATTERN.test(name)) {
    throw new HouseholdError(`invalid ${what === "pet" ? "bot" : what === "house" ? "workspace" : what === "agent" ? "harness" : what} name '${name}': must match ${NAME_PATTERN.source}`);
  }
}

/** House and pet names cannot contain `.`, so no two (house, pet) pairs share a container or volume name. */
export const petContainer = (house: string, pet: string) => `household.${house}.${pet}`;
/** The pet's `$HOME`: its memory, kept when its container goes. */
export const petVolume = (house: string, pet: string) => `${petContainer(house, pet)}.home`;
/**
 * A bot's home as a writer takes it: only `app/homes.ts` makes one (a `HomeHandle` hands it out under the home's lock,
 * bound to the bot's incarnation), so nothing writes into a home by building its name (repo rule home-paths).
 */
export type HomeVolume = string & { readonly __homeVolume: true };
/** What a bot's home volume name is (`petVolume`'s): checked where one is handed in. */
export const HOME_VOLUME = /^household\.[a-z][a-z0-9-]{0,30}\.[a-z][a-z0-9_-]{0,30}\.home$/;
/**
 * The pet's Docker disk (images, containers, named volumes) as VMs made before disks were named per instance mount it:
 * kept when its VM is recreated. Disk names are global to the machine, so this one does not say whose it is.
 */
export const petDockerDisk = (house: string, pet: string) => `${petContainer(house, pet)}.docker`;
/** The Docker disk of a VM a Household instance (`instance`, its id) creates now: its name says it is that instance's. */
export const petScopedDisk = (house: string, pet: string, instance: string) => `${petContainer(house, pet)}.${instance}.docker`;
