import { HouseholdError } from "./errors";

/** House, key and agent names use the original DNS-safe alphabet. */
export const NAME_PATTERN = /^[a-z][a-z0-9-]{0,30}$/;

/** Pet identifiers also allow underscores in container, home and routing names. */
export const PET_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,30}$/;
export const PET_NAME_HINT = "a–z, 0–9, _ and -; starts with a letter, up to 31.";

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
 * The pet's Docker disk (images, containers, named volumes) as VMs made before disks were named per instance mount it:
 * kept when its VM is recreated. Disk names are global to the machine, so this one does not say whose it is.
 */
export const petDockerDisk = (house: string, pet: string) => `${petContainer(house, pet)}.docker`;
/** The Docker disk of a VM a Household instance (`instance`, its id) creates now: its name says it is that instance's. */
export const petScopedDisk = (house: string, pet: string, instance: string) => `${petContainer(house, pet)}.${instance}.docker`;
