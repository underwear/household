import { channelKey } from "./channels";
import { sameOwner, withoutPets, type House } from "./household";
import type { AllowEntry } from "./network-policy";
import type { Secret } from "./secrets";

/**
 * A workspace whose config as written cannot apply (an owner its platform cannot have, more than its budget) stays at
 * what last applied of it. Nothing it adds or changes applies until it is fixed: no new bot, host, secret, folder,
 * channel or owner, and no bot runs on settings it did not run on. What the owner removes or turns off still goes at
 * once, because keeping it would keep access the owner took away. Each thing is told apart by what it is:
 *
 * - a bot by its name: one gone from the config goes, one turned off is off; otherwise it is the last one, as it was;
 * - an owner by platform and id, a channel by its chat, an inbox by its name: gone, they go (an inbox paused is paused);
 * - a host allowed, a secret and a shared folder by everything about them: one changed in any way is gone, and its new
 *   form waits (a folder's bots: only those it still has).
 *
 * What comes back once removed is new again: the result is what the next reload keeps, so nothing removed while the
 * workspace is kept ever returns before its config is fixed.
 */
export function keptWorkspace(last: House, now: House): House {
  const names = new Set(now.pets.map((pet) => pet.name));
  const kept = withoutPets(last, new Set(last.pets.filter((pet) => !names.has(pet.name)).map((pet) => pet.name)));
  const off = new Set(now.pets.filter((pet) => pet.enabled === false).map((pet) => pet.name));
  const chats = new Set(now.channels.map(channelKey));
  const { secrets, volumes, inboxes, ...rest } = kept;
  const keptSecrets = keptSecretsOf(secrets, now.secrets);
  const keptVolumes = (volumes ?? []).flatMap((volume) => {
    const found = now.volumes?.find((each) => each.name === volume.name && each.path === volume.path && each.access === volume.access);
    return found ? [{ ...volume, bots: volume.bots.filter((bot) => found.bots.includes(bot)) }] : [];
  });
  const keptInboxes = (inboxes ?? []).flatMap((inbox) => {
    const found = now.inboxes?.find((each) => each.name === inbox.name);
    return found ? [found.enabled ? inbox : { ...inbox, enabled: false }] : [];
  });
  return {
    ...rest,
    ...(keptSecrets.length ? { secrets: keptSecrets } : {}),
    ...(keptVolumes.length ? { volumes: keptVolumes } : {}),
    ...(inboxes ? { inboxes: keptInboxes } : {}),
    pets: kept.pets.map((pet) => (off.has(pet.name) && pet.enabled !== false ? { ...pet, enabled: false } : pet)),
    people: { ...kept.people, owners: kept.people.owners.filter((owner) => now.people.owners.some((each) => sameOwner(each, owner))) },
    channels: kept.channels.filter((channel) => chats.has(channelKey(channel))),
    network: { ...kept.network, allow: keptAllow(kept.network.allow, now.network.allow) },
  };
}

/** The hosts allowed last that the config still allows exactly as they were. */
export const keptAllow = (last: readonly AllowEntry[], now: readonly AllowEntry[]): AllowEntry[] => last.filter((entry) => now.some((each) => same(each, entry)));

/** The secrets of last that the config still has exactly as they were (value, hosts, header, variable and all). */
export function keptSecretsOf(last: readonly Secret[] | undefined, now: readonly Secret[] | undefined): Secret[] {
  return (last ?? []).filter((secret) => (now ?? []).some((each) => same(each, secret)));
}

/** Whether two values of the config are the same, whatever order their keys came in. */
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : item);

/** A workspace whose config as written cannot apply, and why; `last`: whether it runs on its last working config (else nothing of it runs). */
export interface KeptState {
  reason: string;
  last: boolean;
}

/** What a workspace whose config cannot apply is, in the owner's words, after "workspace <name>: " or "This workspace is ". */
export const keptText = ({ reason, last }: KeptState): string => last
  ? `kept at its last working config: ${reason} (what you add or change waits until this is fixed; what you remove goes at once)`
  : `not started: ${reason} (it has not run since Household started, so its bots wait, stopped with everything of theirs kept, until this is fixed)`;
