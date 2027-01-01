import { z } from "zod";
import type { Household } from "../core/household";
import { NAME_PATTERN } from "../core/names";
import { hiddenFromBots } from "../core/secrets";
import type { KeyListing, KeyValueStore } from "../infra/sqlite-store";

/*
 * Earlier releases' scouts, inert since v0.29 (scouts v2.2 §1): what is left of them in household.yaml (named scouts,
 * capabilities, routine lists, a default scout: the legacy reader's names), in the database (bots' drafts) and on disk
 * (capability skills folders) stays where it is, untouched, so going back to v0.28 is a plain binary swap. The owner sees
 * it here as names and counts only (H7), in the admin's "Old scouts (inactive since v0.29)" list and `house scouts
 * legacy`, and is told once, until they dismiss it. Nothing here is offered to a bot or run.
 */

/** Where the one-time notice keeps whether it was logged and dismissed. */
export const OLD_SCOUTS_NOTICE_KEY = "scouts.legacy-notice.v1";
/** Where earlier releases kept bots' drafts of scouts and of capabilities, per workspace. */
const SCOUT_DRAFTS_PREFIX = "scouts.drafts.v1.";
const CAPABILITY_DRAFTS_PREFIX = "capabilities.drafts.v1.";
const DRAFT_PREFIXES = [SCOUT_DRAFTS_PREFIX, CAPABILITY_DRAFTS_PREFIX] as const;
/** The scout drafts' index of workspaces (`scouts.drafts.v1.houses`): no workspace's drafts. */
const DRAFTS_INDEX = "scouts.drafts.v1.houses";

/** One workspace's old scouts, as the owner sees them: names (each matching its pattern) and counts. */
export interface OldScoutsWorkspace {
  workspace: string;
  scouts: string[];
  capabilities: string[];
  counts: { scouts: number; capabilities: number; routineLists: number; drafts: number; skillsFolders: number };
}
/** What the "Old scouts" list and the notice show. */
export interface OldScoutsView {
  workspaces: OldScoutsWorkspace[];
  /** Capability keys that put a secret's value inside the VM, dropped: `<capability> → <secret>`. */
  vmKeys: { workspace: string; capability: string; secret: string }[];
  /** Secrets hidden from bots that scouts may not use (until the owner allows them). */
  hiddenSecrets: { workspace: string; secret: string }[];
  /** The one-time notice: its lines while it is shown (legacy material exists and it was not dismissed); null otherwise. */
  notice: { lines: string[] } | null;
}

const noticeState = z.object({ logged: z.number().optional(), dismissed: z.number().optional() });
const draftList = z.array(z.unknown());
const draftOf = z.object({ pet: z.string() }).loose();

export interface OldScoutsDeps {
  store: KeyValueStore & Pick<KeyListing, "keysWithPrefix">;
  /** Skills folders earlier capabilities left, per workspace (`legacySkillFolders`). */
  skillFolders(): Map<string, number>;
  /** Whether scouts may use a hidden secret now ("Scouts may use"): such a one is not listed as off. */
  scoutsMayUse?(workspace: string, secret: string): boolean;
  now?(): number;
}

export class OldScouts {
  private readonly now: () => number;
  constructor(private readonly deps: OldScoutsDeps) { this.now = deps.now ?? Date.now; }

  /** How many drafts a workspace's legacy draft lists hold (an unreadable one: none). */
  private drafts(workspace: string): number {
    return DRAFT_PREFIXES.reduce((sum, prefix) => {
      const raw = this.deps.store.get(`${prefix}${workspace}`);
      if (raw === undefined) return sum;
      try { const parsed = draftList.safeParse(JSON.parse(raw)); return sum + (parsed.success ? parsed.data.length : 0); } catch { return sum; }
    }, 0);
  }
  /** Workspaces the database still has drafts of, by their keys' names (those matching the name pattern). */
  private draftWorkspaces(): string[] {
    return DRAFT_PREFIXES.flatMap((prefix) => this.deps.store.keysWithPrefix(prefix).filter((key) => key !== DRAFTS_INDEX).map((key) => key.slice(prefix.length)).filter((name) => NAME_PATTERN.test(name)));
  }
  private state() {
    const raw = this.deps.store.get(OLD_SCOUTS_NOTICE_KEY);
    if (raw === undefined) return {};
    try { const parsed = noticeState.safeParse(JSON.parse(raw)); return parsed.success ? parsed.data : {}; } catch { return {}; }
  }

  /** The old scouts of `household` (its config as read), the database and the disk, as names and counts. */
  view(household: Household): OldScoutsView {
    const folders = this.deps.skillFolders();
    const names = [...new Set([...household.houses.map((house) => house.name), ...this.draftWorkspaces(), ...folders.keys()])];
    const workspaces = names.flatMap((workspace): OldScoutsWorkspace[] => {
      const legacy = household.houses.find((house) => house.name === workspace)?.legacyScouts;
      const counts = {
        scouts: legacy?.scouts.length ?? 0, capabilities: legacy?.capabilities.length ?? 0,
        routineLists: legacy?.scouts.filter((scout) => scout.routine?.length).length ?? 0,
        drafts: this.drafts(workspace), skillsFolders: folders.get(workspace) ?? 0,
      };
      if (!legacy && !counts.drafts && !counts.skillsFolders) return [];
      return [{ workspace, scouts: legacy?.scouts.map((scout) => scout.name) ?? [], capabilities: legacy?.capabilities ?? [], counts }];
    });
    const vmKeys = household.houses.flatMap((house) => (house.legacyScouts?.vmKeys ?? []).map((key) => ({ workspace: house.name, ...key })));
    const hiddenSecrets = household.houses.filter((house) => workspaces.some((each) => each.workspace === house.name)).flatMap((house) => (house.secrets ?? []).filter((secret) => hiddenFromBots(secret) && !this.deps.scoutsMayUse?.(house.name, secret.name)).map((secret) => ({ workspace: house.name, secret: secret.name })));
    const shown = workspaces.length > 0 && this.state().dismissed === undefined;
    return { workspaces, vmKeys, hiddenSecrets, notice: shown ? { lines: noticeLines(workspaces, vmKeys, hiddenSecrets) } : null };
  }

  /** The notice dismissed, for good (a KV flag): the list stays. */
  dismiss(): void { this.deps.store.set(OLD_SCOUTS_NOTICE_KEY, JSON.stringify({ ...this.state(), dismissed: this.now() })); }

  /** Its one log line, once ever: the notice's first line and where to look, when there is something to say. */
  logOnce(view: OldScoutsView, log: (line: string) => void): void {
    if (!view.notice || this.state().logged !== undefined) return;
    this.deps.store.set(OLD_SCOUTS_NOTICE_KEY, JSON.stringify({ ...this.state(), logged: this.now() }));
    log(`scouts: ${view.notice.lines[0]} ${view.notice.lines[1]} See house scout legacy.`);
  }

  /**
   * A deleted bot's drafts go from the legacy draft lists (a narrowing edit, as their earlier release did): going back,
   * a bot made later under its name finds none of them. Entries that aren't drafts are kept as they are.
   */
  forgetBot(prefix: (typeof DRAFT_PREFIXES)[number], workspace: string, pet: string): void {
    const key = `${prefix}${workspace}`, raw = this.deps.store.get(key);
    if (raw === undefined) return;
    let list: unknown[];
    try { const parsed = draftList.safeParse(JSON.parse(raw)); if (!parsed.success) return; list = parsed.data; } catch { return; }
    const kept = list.filter((entry) => { const draft = draftOf.safeParse(entry); return !draft.success || draft.data.pet !== pet; });
    if (kept.length === list.length) return;
    if (kept.length) this.deps.store.set(key, JSON.stringify(kept));
    else this.deps.store.delete(key);
  }
}

/** The legacy draft lists' prefixes, for the bot deletion's scopes. */
export const SCOUT_DRAFTS = SCOUT_DRAFTS_PREFIX;
export const CAPABILITY_DRAFTS = CAPABILITY_DRAFTS_PREFIX;

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** What the one-time notice says (scouts v2.2 §1): what stopped working, the dropped keys, the hidden secrets, routines later. */
export function noticeLines(workspaces: readonly OldScoutsWorkspace[], vmKeys: OldScoutsView["vmKeys"], hidden: OldScoutsView["hiddenSecrets"]): string[] {
  const sum = (field: keyof OldScoutsWorkspace["counts"]) => workspaces.reduce((total, each) => total + each.counts[field], 0);
  const routine = sum("routineLists");
  return [
    "Scouts were simplified in v0.29: your bots now start one standard scout with a browser and base tools, and you approve each run on its card.",
    `Turned off and kept as they were: ${plural(sum("scouts"), "named scout")}${routine ? ` (${plural(routine, "with a routine list", "with routine lists")})` : ""}, ${plural(sum("capabilities"), "capability", "capabilities")}, ${plural(sum("drafts"), "draft")}, ${plural(sum("skillsFolders"), "skills folder")}. What stopped working: named scouts, routine scouts, their own harness and size, instructions, repository clone, install scripts, capability keys and skills, drafts and Test install. Routines take their place: saved scout briefs a bot starts by name, each run on its full Run card (Scouts → Routines).`,
    ...(vmKeys.length ? [`Keys that put a value inside the VM are gone: ${vmKeys.map((key) => `${key.workspace}/${key.capability} → ${key.secret}`).join(", ")}.`] : []),
    ...(hidden.length ? [`Secrets that were for scouts only stay hidden from bots, and scouts may not use them until you allow it (Secrets → Scouts may use): ${hidden.map((each) => `${each.workspace}/${each.secret}`).join(", ")}.`] : []),
    "Their names: Scouts → Old scouts, or house scout legacy. Going back to v0.28 finds them as they were; showing to bots or deleting a secret an old scout used asks you to confirm first, since v0.28 would pause that workspace until it is fixed.",
  ];
}

/** One line of what is left of earlier releases' scouts (`house doctor`'s info, `house status`). */
export function oldScoutsSummary(view: Pick<OldScoutsView, "workspaces">): string {
  const sum = (field: keyof OldScoutsWorkspace["counts"]) => view.workspaces.reduce((total, each) => total + each.counts[field], 0);
  return `old scouts (inactive since v0.29), kept for going back: ${plural(sum("scouts"), "named scout")}, ${plural(sum("capabilities"), "capability", "capabilities")}, ${plural(sum("drafts"), "draft")}, ${plural(sum("skillsFolders"), "skills folder")} in ${plural(view.workspaces.length, "workspace")} (house scout legacy)`;
}
