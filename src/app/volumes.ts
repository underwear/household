import { profileOf, roleOf } from "../core/agent-profile";
import { CLOCK, type Clock } from "../core/clock";
import { cardText, html } from "../core/card";
import { HouseholdError } from "../core/errors";
import { petDisplay, withoutPets, type House, type Household } from "../core/household";
import { carriesAnyHouseholdTag } from "../core/tags";
import { botsTouched, describeFiles, nestingProblem, VOLUME_ACCESS, volumeNameSchema, volumesOf, volumeTarget, type Volume, type VolumeAccess } from "../core/volumes";
import { VOLUME_REQUEST_TOOL } from "../core/instructions";
import type { PetIdentity } from "../infra/agent-api";
import type { McpTool } from "../infra/mcp-server";
import { ensureFolder, inspectFolder, overlapOf, volumeOverlap, type FolderInfo, type ProtectedFolder } from "../infra/volume-folders";
import type { Admission, OwnerCard } from "./chat";
import { botErrors, failureLog, type BotErrors } from "./bot-errors";
import type { Requester } from "./owner-requests";

/** `cancelled`: approved on a card whose request may no longer go on (the plugin it came through is off, say). */
type Decision = "waiting" | "approve" | "deny" | "cancelled";
type Action = "create" | "update" | "delete";

export interface VolumeRequestOptions {
  /** The house as Household runs it now. */
  house(name: string): House | undefined;
  /** Every workspace's volumes as Household runs them (`name` is the workspace's own). */
  volumes(): (Volume & { house: string })[];
  /** The house as the config has it now: an approval is checked against it before it is written. */
  current(name: string): Promise<House | undefined>;
  /** Host folders no bot may get (infra/volume-folders.ts `protectedFolders`). */
  protectedDirs: () => readonly string[];
  /** The isolation predicate at share time (`PetPlane.msbIsolation` with the folder to share); none: not checked. */
  msbShareCheck?: (share: string) => string | undefined;
  /**
   * Writes the volume (`undefined`: removes it), refused when it is no longer `expected`. `accepted`: run once the write
   * passed every check and is to be made, under the config's lock (a new folder made then: a refused one makes none).
   */
  write(house: string, name: string, volume: Volume | undefined, expected: Volume | null, verify?: () => void, accepted?: () => Promise<void>): Promise<void>;
  /**
   * The bots' incarnations now (D-39), by name: a share is bound to its bots as it was asked, and refused at its write
   * when one was deleted (and another made under its name) since. None: not bound.
   */
  identities?(house: string, bots: readonly string[]): Record<string, string | undefined>;
  /** The running VMs (the bots and their sideworkers) a change to these bots' mounts restarts. */
  affected(house: string, bots: string[]): Promise<string[]>;
  /** Asks a bot to finish its turn before its VM restarts; the returned function lets delivery go on. */
  prepareRestart(house: string, pet: string, notice: string): Promise<() => void>;
  choose(house: string, pet: string, card: OwnerCard<Decision>, signal: AbortSignal, at?: Admission): Promise<Decision | undefined>;
  /** Where a request's card belongs, taken as the bot asks (`Chat.admission`): never a turn that starts while it is checked. */
  admit?(house: string, pet: string): Admission;
  /** An internal message to a bot (queued: a restarting one gets it in its new session). */
  notify(house: string, pet: string, text: string): void;
  log(text: string): void;
  /** What the asking bot may be told of a failure (app/bot-errors.ts); the owner's log has the rest. */
  botErrors?: BotErrors;
  clock?: Clock;
  waitMs?: number;
}

/**
 * A request waiting for its owner (one per house). `requester`: made through a plugin (`ctx.ownerRequests`); `cancelled`:
 * why it was cancelled (that plugin's run ended, or it may no longer go on at the press), told to the bot and on the
 * card. `stage`: its folder being looked at (no card yet), its card waiting for the owner, or approved and being applied
 * (nothing cancels it then, and it keeps the workspace's slot until its write is done).
 */
interface Pending { pet: string; controller: AbortController; requester?: Requester; cancelled?: string; stage: "inspecting" | "waiting" | "applying" }

const WAIT_MS = 10 * 60_000;
const HOUR = 60 * 60_000;
const MAX_REQUESTS = 10;
const accessWord = (access: VolumeAccess) => (access === "write" ? "read-write" : "read-only");
const safeText = (text: string) => text.replace(/[\p{Cc}\p{Cf}<>]/gu, " ");

/** A bot's requests to add, change or remove a volume of its workspace: each one waits for its owner's approval. */
export class VolumeRequests {
  private readonly clock: Clock;
  /** At most one request per house waits for its owner. */
  private readonly pending = new Map<string, Pending>();
  private readonly rate = new Map<string, number[]>();
  private readonly tasks = new Set<Promise<void>>();
  private stopped = false;

  private readonly botErrors: BotErrors;
  constructor(private readonly options: VolumeRequestOptions) {
    this.clock = options.clock ?? CLOCK;
    this.botErrors = options.botErrors ?? botErrors(failureLog((text) => options.log(text)));
  }

  /**
   * A bot's request (`requester`: made through a plugin's `ctx.ownerRequests`, checked again before its card is raised,
   * after its folder is looked at, and at the owner's press, and cancelled while it waits as that plugin's run ends).
   */
  async request(house: string, pet: string, args: { action?: unknown; name?: unknown; path?: unknown; access?: unknown; bots?: unknown; reason?: unknown }, requester?: Requester): Promise<Record<string, unknown>> {
    const at = this.options.admit?.(house, pet);
    const action = (args.action ?? "create") as Action;
    if (!["create", "update", "delete"].includes(action)) throw new HouseholdError("action must be create, update or delete");
    if (!volumeNameSchema.safeParse(args.name).success) throw new HouseholdError("name must start with a–z and contain only a–z, 0–9 or hyphens, up to 31 characters");
    const name = args.name as string;
    if (typeof args.reason !== "string" || !args.reason.trim() || args.reason.length > 600 || /[\p{Cc}\p{Cf}]/u.test(args.reason) || carriesAnyHouseholdTag(args.reason))
      throw new HouseholdError("reason must be 1–600 characters without control characters or Household tags");
    if (args.access !== undefined && !VOLUME_ACCESS.includes(args.access as VolumeAccess)) throw new HouseholdError("access must be read or write");
    if (args.path !== undefined && (typeof args.path !== "string" || args.path.length > 1024)) throw new HouseholdError("path must be a host folder: an absolute path or ~/…");
    if (args.bots !== undefined && (!Array.isArray(args.bots) || args.bots.length > 64 || args.bots.some(bot => typeof bot !== "string"))) throw new HouseholdError("bots must be a list of bot names");
    if (action === "delete" && [args.path, args.access, args.bots].some(value => value !== undefined)) throw new HouseholdError("delete only takes name and reason");
    if (action === "update" && [args.path, args.access, args.bots].every(value => value === undefined)) throw new HouseholdError("update needs path, access or bots");
    if (action === "create" && args.path === undefined) throw new HouseholdError("create needs path: the host folder to share");

    const configured = this.options.house(house);
    const member = configured?.pets.find(p => p.name === pet && profileOf(p).volumes === "own");
    if (this.stopped || !configured || !member) return { status: "refused", message: "Only a bot of the workspace can ask for its folders." };
    const existing = configured.volumes?.find(volume => volume.name === name);
    if (action === "create" && existing) return { status: "refused", message: `Volume ${name} already exists: use action update to change it.` };
    if (action !== "create" && !existing) return { status: "refused", message: `No volume ${name} in this workspace.` };
    const bots = args.bots === undefined ? (existing?.bots ?? [pet]) : [...new Set(args.bots as string[])];
    const unknown = bots.filter(bot => !configured.pets.some(p => p.name === bot && profileOf(p).volumes === "own"));
    if (unknown.length) return { status: "refused", message: `Unknown bots: ${unknown.join(", ")}.` };
    // Its bots as it comes in (D-39), before any wait: checked again inside its write.
    const asked = action === "delete" ? undefined : this.options.identities?.(house, bots);
    if (this.pending.has(house)) return { status: "busy", message: "This workspace already has a folder request waiting for its owner. Wait for its outcome." };
    const recent = (this.rate.get(house) ?? []).filter(time => time > this.clock.now() - HOUR);
    if (recent.length >= MAX_REQUESTS) return { status: "busy", message: "This workspace has reached its hourly limit of folder requests." };
    // Taken before the first wait (a folder's files take a while to count): parallel calls never get two cards, and a
    // refused request counts toward the hour too.
    recent.push(this.clock.now());
    this.rate.set(house, recent);
    const pending: Pending = { pet, controller: new AbortController(), stage: "inspecting", ...(requester ? { requester } : {}) };
    this.pending.set(house, pending);
    const refuse = (message: string) => {
      if (this.pending.get(house) === pending) this.pending.delete(house);
      return { status: "refused", message };
    };

    let folder: FolderInfo | undefined;
    const path = args.path === undefined ? existing?.path : args.path as string;
    if (path !== undefined && action !== "delete") {
      try { folder = await inspectFolder(path, this.options.protectedDirs(), this.options.msbShareCheck); }
      catch (error) { return refuse(error instanceof HouseholdError ? error.message : "That folder cannot be shared."); }
      if (args.path === undefined && folder.path !== existing!.path) return refuse(`Volume ${name}'s folder is no longer the one that was shared (a part of its path is a link now): your human can share it again.`);
    }
    const after: Volume | undefined = action === "delete" ? undefined : {
      name, path: folder?.path ?? existing!.path, access: (args.access as VolumeAccess | undefined) ?? existing?.access ?? "read", bots,
      ...(existing?.note ? { note: existing.note } : {}),
    };
    if (after) {
      const nested = nestingProblem(after.path, after.access, this.options.volumes().filter(other => !(other.house === house && other.name === name)));
      if (nested) return refuse(nested);
    }
    if (this.stopped) return refuse("Household is stopping.");
    // Checked again before its card is raised (its folder took a while to look at): the plugin it came through still on,
    // its caller still the one that asked; or the plugin's turning off cancelled it meanwhile.
    const before = pending.cancelled ?? (pending.controller.signal.aborted ? "the bot that asked is gone, so this was cancelled; nothing changed" : requester?.problem());
    if (before !== undefined) return refuse(before);
    const snapshot = existing ? structuredClone(existing) : null;
    let card: OwnerCard<Decision>;
    try { card = this.card(configured, member.title ?? petDisplay(member), action, args.reason.trim(), snapshot ?? undefined, after, folder); }
    catch { return refuse("The request could not be shown to your human."); }
    if (requester) card = this.checkedAtPress(card, pending);
    pending.stage = "waiting";
    const cancelTimer = this.clock.after(this.options.waitMs ?? WAIT_MS, () => pending.controller.abort());
    const task = (async () => {
      try {
        const aborted = new Promise<undefined>(resolve => pending.controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
        let decision = await Promise.race([this.options.choose(house, pet, card, pending.controller.signal, at), aborted]);
        // At the press: the plugin it came through still on in the run that asked, its caller still the one that asked.
        if (decision === "approve" && requester && !pending.controller.signal.aborted) {
          const problem = requester.problem();
          if (problem !== undefined) { pending.cancelled = problem; decision = "cancelled"; }
        }
        if (pending.cancelled !== undefined && decision !== "deny") {
          this.notify(house, pet, `Household: your request to ${action} folder ${name} was cancelled: ${pending.cancelled}.`);
          this.options.log(`volume request cancelled: ${house}/${pet} ${action} ${name}: ${pending.cancelled}`);
          return;
        }
        if (decision !== "approve" || pending.controller.signal.aborted || this.stopped) {
          this.notify(house, pet, `Household: your request to ${action} folder ${name} was ${decision === "deny" ? "denied" : "not answered"}. Nothing changed.`);
          this.options.log(`volume request ${decision === "deny" ? "denied" : "expired"}: ${house}/${pet} ${action} ${name}`);
          return;
        }
        cancelTimer();
        pending.stage = "applying";
        await this.apply(house, pet, action, name, after, snapshot, asked);
      } catch (error) {
        const reason = this.botErrors.text(error, { house, pet, what: `folder request ${action} ${name}` });
        this.notify(house, pet, `Household: your folder request (${action} ${name}) could not be applied: ${reason}. Nothing changed; your human can check the workspace's Volumes page.`);
        this.options.log(`volume request failed: ${house}/${pet} ${action} ${name}: ${reason}`);
      } finally {
        cancelTimer();
        pending.controller.abort();
        if (this.pending.get(house) === pending) this.pending.delete(house);
      }
    })();
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task));
    this.options.log(`volume requested: ${house}/${pet} ${action} ${name}`);
    const restarts = botsTouched(snapshot ? [snapshot] : [], after ? [after] : []).includes(pet);
    return { status: "pending", action, name, restarts_vm_if_approved: restarts, message: restarts
      ? "Your human was asked in the chat. If they approve, your VM restarts and this session ends: save what you need to Household memory now (your home stays). Household tells you the outcome after the restart; a denial changes nothing."
      : "Your human was asked in the chat. This change does not touch your own folders, so your VM does not restart; the bots it touches do. Household tells you the outcome." };
  }

  /** The owner's card: who asks, why, what would change, and what approving does. */
  private card(house: House, who: string, action: Action, reason: string, before: Volume | undefined, after: Volume | undefined, folder?: FolderInfo): OwnerCard<Decision> {
    const title = (bots: string[]) => bots.map(bot => html(house.pets.find(p => p.name === bot) ? petDisplay(house.pets.find(p => p.name === bot)!) : bot)).join(", ") || "none";
    const facts = (volume: Volume, info?: FolderInfo) => [
      `Folder: <code>${html(volume.path)}</code>`,
      ...(info ? [`Holds: ${html(describeFiles(info))}`] : []),
      `Access: ${accessWord(volume.access)}`,
      `Bots: ${title(volume.bots)}`,
      `In their VMs: <code>${volumeTarget(volume.name)}</code>`,
    ];
    const name = (after ?? before)!.name;
    const restarted = botsTouched(before ? [before] : [], after ? [after] : []);
    const warning = folder?.warning ? [`⚠️ ${html(folder.warning)}`] : [];
    const text = cardText({
      title: `${html(safeText(who))} ${action === "create" ? "asks to share a folder" : action === "update" ? `asks to change shared folder ${name}` : `asks to stop sharing folder ${name}`}`,
      quote: { label: "Why", text: reason }, cut: false,
      facts: action === "create" ? [...facts(after!, folder), ...warning]
        : action === "delete" ? facts(before!)
        : ["Before:", ...facts(before!), "After:", ...facts(after!, folder), ...warning], // a line each: a fact is one line
      note: [
        action === "delete" ? "Unmounts it; the folder and its files stay on your computer." : folder && !folder.exists ? (after?.path !== before?.path ? "Household creates the folder." : "The folder is not there now (an unplugged disk?): it is mounted once it is back.") : "",
        restarted.length ? `Approving restarts the VM of ${title(restarted)}${house.pets.some(p => profileOf(p).volumes === "parent" && restarted.includes(profileOf(p).parent!)) ? " and their sideworkers" : ""} once its turn ends (homes stay).` : "",
        "Expires in 10 minutes.",
      ].filter(Boolean).join(" "),
    });
    return {
      text, format: "html", start: "waiting",
      view: state => state === "waiting" ? { choices: [[action === "delete" ? "Stop sharing" : "Approve"], ["Deny"]] } : { outcome: state === "approve" ? "Approved" : "Denied" },
      press: (state, index) => state === "waiting" ? (index === 0 ? "approve" : index === 1 ? "deny" : state) : state,
    };
  }

  /**
   * `card` with the press checked: an approval of a request that may no longer go on (`requester.problem`) cancels it
   * there, the card saying why; and a card cancelled by its plugin's run ending says so.
   */
  private checkedAtPress(card: OwnerCard<Decision>, pending: Pending): OwnerCard<Decision> {
    const checked: OwnerCard<Decision> = {
      ...card,
      view: (state) => state === "cancelled" ? { outcome: `Cancelled: ${pending.cancelled ?? "this request may no longer go on"}` } : card.view(state),
      cancelledLine: () => (pending.cancelled === undefined ? undefined : `Cancelled: ${pending.cancelled}`),
      act: async (state, index) => {
        const next = card.press(state, index);
        if (next !== "approve") return next;
        const problem = pending.requester?.problem();
        if (problem === undefined) return next;
        pending.cancelled = problem;
        return "cancelled";
      },
    };
    // Read as it is cancelled: one its plugin's run ended says why; any other (a time-out) ends as every card does.
    Object.defineProperty(checked, "cancelledText", { enumerable: true, get: () => (pending.cancelled === undefined ? undefined : () => `${card.text}\n\n<b>Cancelled:</b> ${html(pending.cancelled!)}`) });
    return checked;
  }

  /**
   * Plugin `plugin`'s run ended (turned off, failed): its request still waiting for the owner is cancelled with `words`,
   * the card closed and the bot told. One already approved and being applied finishes: it is one write under the
   * config's lock.
   */
  endPlugin(plugin: string, words: string): void {
    for (const [house, pending] of this.pending) {
      if (pending.requester?.plugin !== plugin || pending.stage === "applying" || pending.controller.signal.aborted) continue;
      this.cancel(house, pending, words);
    }
  }

  /**
   * Cancels `pending` (of workspace `house`), every way a request is cancelled (its plugin's run ended, its bot removed):
   * `words`, when given, are what its bot and card are told. Its folder still being looked at (no card yet), the
   * workspace's slot is free at once, not when that returns (which then raises no card); a card waiting frees it as its
   * task ends, a moment later; an approved write in progress keeps it (aborting stops no part of it).
   */
  private cancel(house: string, pending: Pending, words?: string): void {
    if (words !== undefined) pending.cancelled ??= words;
    pending.controller.abort();
    if (pending.stage === "inspecting" && this.pending.get(house) === pending) this.pending.delete(house);
  }

  /** Lets the touched bots finish their turns, writes the change and reloads, then tells the asking bot. */
  private async apply(house: string, pet: string, action: Action, name: string, after: Volume | undefined, snapshot: Volume | null, asked?: Record<string, string | undefined>): Promise<void> {
    const current = await this.options.current(house);
    if (!current?.pets.some(p => p.name === pet)) throw new HouseholdError("the bot is gone");
    if (JSON.stringify(current.volumes?.find(volume => volume.name === name) ?? null) !== JSON.stringify(snapshot)) throw new HouseholdError("the volume changed while waiting for approval");
    if (after?.bots.some(bot => !current.pets.some(p => p.name === bot))) throw new HouseholdError("one of its bots is gone");
    // Checked again: the folder may have changed in the minutes the card waited (a part of its path made a link).
    const fresh = after && (await inspectFolder(after.path, this.options.protectedDirs(), this.options.msbShareCheck)).path;
    if (after && fresh !== after.path) throw new HouseholdError("the folder is no longer the one that was shown");
    // Made only for a new folder (an unplugged disk's mount point is not filled with an empty one), and only once the
    // write is accepted, under the config's lock: one refused (its bots replaced, the volume changed) leaves none.
    const accepted = after && after.path !== snapshot?.path ? () => ensureFolder(after.path) : undefined;
    const touched = botsTouched(snapshot ? [snapshot] : [], after ? [after] : []);
    const releases: (() => void)[] = [];
    try {
      const vms = await this.options.affected(house, touched);
      const done = await Promise.allSettled(vms.map(vm => this.options.prepareRestart(house, vm, vm === pet
        ? `Household: your human approved your folder request (${action} ${name}). Household will restart your VM to apply it. Save what you need to Household memory now, then finish this turn; do not start new work. Your home stays. You have at most three minutes.`
        : `Household: your human changed the shared folders of your workspace (${name}). Household will restart your VM to apply it. Save what you need to Household memory now, then finish this turn; do not start new work. Your home stays. You have at most three minutes.`)));
      for (const result of done) if (result.status === "fulfilled") releases.push(result.value);
      if (this.stopped) throw new HouseholdError("Household stopped before it could apply it");
      // Its bots as it was asked: one deleted (and another made under its name) since gets no share of it. Checked by
      // the write itself, under the config's lock.
      const verify = asked && after ? () => {
        const now = this.options.identities!(house, Object.keys(asked));
        const replaced = after.bots.filter((bot) => !(bot in asked) || now[bot] !== asked[bot]);
        if (replaced.length) throw new HouseholdError(`${replaced.join(", ")} was deleted (or another bot made under its name) since this was asked: the folder is not shared`);
      } : undefined;
      await this.options.write(house, name, after, snapshot, verify, accepted);
    } finally {
      for (const release of releases) release();
    }
    this.options.log(`volume ${action}: ${house}/${pet} ${name} approved`);
    this.notify(house, pet, action === "delete"
      ? `Household: folder ${name} is no longer shared; ${volumeTarget(name)} is gone from your VM. Its files stay on your human's computer.`
      : `Household: folder ${name} is mounted at ${volumeTarget(name)} (${accessWord(after!.access)}) for ${after!.bots.join(", ")}.${after!.bots.includes(pet) ? "" : " You are not one of its bots, so it is not in your VM."}`);
  }

  private notify(house: string, pet: string, text: string): void {
    try { this.options.notify(house, pet, text); } catch { /* the asking bot may be gone */ }
  }

  /** Drops the requests of bots that left the config. */
  /** `frozen`: the workspaces whose config drives no cleanup now (paused): nothing of theirs is dropped. */
  setPets(pets: { house: string; pet: string }[], frozen: ReadonlySet<string> = new Set()): void {
    this.drop((house, pet) => !frozen.has(house) && !pets.some(p => p.house === house && p.pet === pet));
  }
  /** A deleted bot's requests go, whatever the config says now (a bot made again under its name asked none of them). */
  forget(house: string, pet: string): void { this.drop((h, p) => h === house && p === pet); }
  private drop(gone: (house: string, pet: string) => boolean): void {
    for (const [house, pending] of this.pending) if (gone(house, pending.pet)) this.cancel(house, pending);
  }

  /**
   * Resolves once every request already registered when it is called has ended (its owner's answer applied or not, its
   * bot told), including those still waiting for their owner: with a card open, it waits until the card is decided or
   * expires. A `request()` that has not returned yet may not be covered.
   */
  async idle(): Promise<void> { await Promise.allSettled([...this.tasks]); }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const pending of this.pending.values()) pending.controller.abort();
    await this.idle();
  }
}

export function volumeRequestTool(requests: VolumeRequests): McpTool<PetIdentity> {
  return {
    name: VOLUME_REQUEST_TOOL,
    description: "RESTARTS YOUR VM: once your human approves a change to your own folders, Household asks you to finish your turn and then restarts your VM to mount it, so this session ends (your home and Household memory stay; save what you need to memory before or when asked). Every other bot the change touches restarts the same way; the result says restarts_vm_if_approved. Ask your human to share a folder of their computer with bots of your workspace (create), change one (update: its folder, access or bots), or stop sharing it (delete). Each needs their approval in the chat. A folder is mounted at /volumes/<name>, read-only or read-write for all its bots alike; one that does not exist is created. path is a host path, absolute or ~/…; bots default to you on create. Delete unmounts only: the files stay. One request per workspace at a time; returns at once, and Household tells you the outcome after the restart.",
    inputSchema: { type: "object", additionalProperties: false, required: ["name", "reason"], properties: {
      action: { type: "string", enum: ["create", "update", "delete"] },
      name: { type: "string", pattern: "^[a-z][a-z0-9-]{0,30}$" },
      path: { type: "string", maxLength: 1024 },
      access: { type: "string", enum: [...VOLUME_ACCESS] },
      bots: { type: "array", items: { type: "string" }, maxItems: 64 },
      reason: { type: "string", minLength: 1, maxLength: 600 },
    } },
    async call({ house, pet }, args) {
      return JSON.stringify(await requests.request(house, pet, { action: args.action, name: args.name, path: args.path, access: args.access, bots: args.bots, reason: args.reason }));
    },
  };
}

/**
 * The household without the bots (their sideworkers too) a volume of which overlaps a protected folder (Household's or
 * microsandbox's own: msb's storage moved into or over a shared folder, say), and a warning for each: they are not
 * started, and a running one is stopped, until the folder is no longer shared or no longer overlaps.
 */
export async function withoutOverlappingVolumes(household: Household, folders: readonly ProtectedFolder[], msbOverlap: (path: string) => string | undefined = () => undefined): Promise<{ household: Household; warnings: string[] }> {
  const warnings: string[] = [];
  const houses = await Promise.all(household.houses.map(async (house) => {
    const overlaps = new Map<string, (pet: House["pets"][number]) => string>();
    for (const volume of house.volumes ?? []) {
      // Household's own folders (`protectedFolderList`), or msb's files (`msbIsolation`, this share alone).
      const folder = await overlapOf(volume.path, folders);
      const msb = folder ? undefined : msbOverlap(volume.path);
      if (folder) overlaps.set(volume.name, (pet) => volumeOverlap(house.name, roleOf(pet), pet.name, volume, folder));
      else if (msb) overlaps.set(volume.name, (pet) => `workspace ${house.name}: ${roleOf(pet)} ${pet.name} is not started: its volume ${volume.name} (${volume.path}) reaches microsandbox's files (${msb}); stop sharing that folder`);
    }
    if (!overlaps.size) return house;
    const names = new Set<string>();
    for (const pet of house.pets) {
      const volume = volumesOf(house, pet).find((each) => overlaps.has(each.name));
      if (!volume) continue;
      names.add(pet.name);
      warnings.push(overlaps.get(volume.name)!(pet));
    }
    return withoutPets(house, names);
  }));
  return { household: { ...household, houses }, warnings };
}
