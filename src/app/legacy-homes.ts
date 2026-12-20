import type { IncarnationStore } from "../infra/incarnation-store";

/** One agent's home in the homes' folder, by its workspace and name. */
export interface HomeName { house: string; name: string }

/** What the conservative rule (D-38) reads of a name now: the config, the records and a VM inventory read just before. */
export interface HomeFacts {
  incarnations: Pick<IncarnationStore, "owner" | "held" | "ensure" | "claim" | "recordDormant" | "hasRetired">;
  /** Whether the name is a bot of the config. */
  configuredBot: (house: string, name: string) => boolean;
  /** Whether a running sideworker's record has the name (its incarnation is made by state migration 13 or its spawn). */
  runningSideworker: (house: string, name: string) => boolean;
  /** Whether the name was ever a sideworker's: a record, `used-by` or `used-names`, a `sideworker/…` placement. */
  sideworkerHistory: (house: string, name: string) => boolean;
  /** The VM of this Household under the name, as just listed: whether it was placed as a bot (or before placements were recorded). */
  vm: (house: string, name: string) => { bot: boolean } | undefined;
  /** Whether a VM mounts the home, in whatever state (its own, or one of its sideworkers'). */
  mounted: (house: string, name: string) => boolean;
  /** Moves the home into the archive (`legacy-<name>-<time>`), nothing deleted; throws when it cannot. */
  archive: (house: string, name: string) => Promise<void>;
}

/**
 * Each home with no recorded owner (one from before owners were recorded) gets one by a conservative rule, never by
 * inference from old records (D-38): a running sideworker's is its own; a bot of the config owns it only when the name
 * was never a sideworker's; a bot taken out by hand owns it (dormant, revived if it is put back) only when its kept VM
 * is there. Every other such home is archived, nothing deleted, and the name starts fresh; one any VM mounts is
 * left in place (looked at again later), and so is one that cannot be moved. Resolves to those left, with why.
 * Idempotent: a home with an owner, or archived, is not looked at again. The owners come from the state found at the
 * start (`attribute`); looked at again later (a reload), a home left is only archived, never given to a bot configured
 * since.
 */
export async function ownLegacyHomes(homes: readonly HomeName[], facts: HomeFacts, attribute = true): Promise<(HomeName & { why: string })[]> {
  const { incarnations } = facts;
  const left: (HomeName & { why: string })[] = [];
  for (const home of homes) {
    const { house, name } = home;
    if (incarnations.owner(house, name) !== undefined) continue;
    const held = incarnations.held(house, name);
    if (!attribute) { /* only archived */ } else if (facts.runningSideworker(house, name)) {
      if (held?.role === "sideworker") { incarnations.claim(house, name, held.id); continue; }
    } else if (facts.configuredBot(house, name)) {
      if (!facts.sideworkerHistory(house, name)) {
        // The bot from before incarnations whose home it is: its chat history all its own, unless the name had a life
        // before (then only from now: never a predecessor's).
        const own = held?.role === "bot" ? held : incarnations.ensure(house, name, "bot", undefined, incarnations.hasRetired(house, name) ? "now" : "all");
        if (own) { incarnations.claim(house, name, own.id); continue; }
      }
    } else if (facts.vm(house, name)?.bot) {
      incarnations.claim(house, name, (held?.role === "bot" ? held : incarnations.recordDormant(house, name)).id);
      continue;
    }
    if (facts.mounted(house, name)) { left.push({ ...home, why: "a VM under its name uses it" }); continue; }
    try { await facts.archive(house, name); }
    catch (error) { left.push({ ...home, why: error instanceof Error ? error.message : String(error) }); }
  }
  return left;
}
