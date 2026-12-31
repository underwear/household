import { existsSync, lstatSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HouseholdError } from "../core/errors";
import { grantWords, type PluginGrant } from "../core/plugin";
import { formatOutboundEntry } from "../core/outbound";
import { grantNamesOf, parseManifestText, pluginSection, type PluginManifest } from "../core/plugin-manifest";
import { digestPluginFolder, readPluginManifest, scanLine, scanPluginFolder, sourceOverlap, stagePluginCopy, sweepStaging, type GuardedFolder } from "../infra/plugin-sources";
import type { PluginRecord, PluginRecords } from "../infra/plugin-store";
import { pluginSkillsProblem } from "../infra/skill-copy";
import type { Household } from "../core/household";
import { pluginsDir, stagingDir, type PluginHost } from "./plugin-host";

/*
 * Adding a local plugin (p3-design.md §8, M5), in two steps the owner sees: the folder is copied once into staging
 * (no link followed), and everything shown of it (its manifest, grants and digest, the scan's verdict) comes from that
 * copy. Confirming by that digest moves the same copy into `<stateDir>/plugins/<id>/`: what the owner saw is what is
 * installed, whatever happens to the source meanwhile. A plugin starts off; the owner turns it on.
 *
 * Replacing (or removing) a local plugin (P8.0d) is refused while it is turned on, so "added, off" is true and no new
 * code starts at a later reload. Turned on is judged by household.yaml as written (read under its lock by the caller:
 * `enabled: true`, or a section that can't be read) and by the host: running, turning off, wanted or failed for a broken
 * section as last reconciled (an off written but not applied yet), or (`busy`) an enable, a retry or a disable under
 * way. The one exception puts back the code the owner approved: the copy's digest is the record's, its `--override` the
 * record's, and the host failed it because its copy is missing (`PluginHost.codeMissing`, a restore brings no plugin
 * code, or its folder was deleted before a start), with the folder still absent. It stays turned on and starts at the
 * next reload (`restores`); the owner's `house plugin enable` starts it now. Both are checked again at the
 * confirmation, against the record and the outcome the preview was made with, and the client must say it knows
 * (`acknowledged`): an older house command, which would say "off", is refused. Its waiting cards (a connector's changes waiting for the owner) are never
 * acted on by an add: put back this way, they wait, undecidable, until its code runs, and are then decided by the owner
 * as before (pinned to that same build); turned off, they are cancelled (the owner's off), and an add and a turning on
 * later bring none of them back. An archive restore cancels every waiting card at the next start in any case.
 */

/** What `preview` shows the owner before they confirm. */
export interface PluginPreview {
  nonce: string;
  digest: string;
  manifest: { id: string; label: string; version: string; description: string; engines: string };
  grants: { grant: PluginGrant; words: string }[];
  /** The hosts it connects to (`household.outbound.hosts`, canonical): none without the grant `outbound`. */
  outbound: string[];
  warnings: string[];
  /**
   * The local plugin of its id it replaces (off), to compare: its grants and the outbound hosts the owner approved
   * (none known for one added before they were recorded: every host is then new).
   */
  replaces?: {
    version: string; digest: string; grants: string[]; outbound: string[]; /** Its hosts the replaced one was not approved for. */ newHosts: string[];
    /** The variables its harnesses set in bots that the replaced one's did not (all when that one's code can't be read, unless the same). */
    newEnvNames: string[];
  };
  /**
   * Set when confirming puts back the code the owner approved, in place of a copy that is missing, while the plugin is
   * turned on: it then starts at the next reload, as it is turned on (its confirmation must acknowledge it). Otherwise it
   * is installed off.
   */
  restores?: true;
  /** What of a plugin of its id it takes over, and whom it decides about: shown when there is any. */
  inherits?: {
    /** The names of its settings in household.yaml (`plugins.<id>.settings`): it reads them. */
    settings: string[];
    /** What Household keeps for a plugin of its id (its data), which it reads and may change; absent when none. */
    data?: string;
    /** Its platforms the workspaces have owners on, with how many: who they are is its code's to say. */
    ownerPlatforms: { platform: string; owners: number }[];
  };
}

export const OVERRIDE_WARNING = "it shares the built-in's data. If it migrates that data, removing it leaves data newer than the built-in, which then stays off until Household is updated.";

export interface PluginInstallsDeps {
  stateDir: string;
  host: PluginHost;
  records: PluginRecords;
  /** The folders a plugin's source may neither be inside nor hold: bots' writable volumes, their homes, Household's own. */
  guarded(): Promise<GuardedFolder[]>;
  now?: () => number;
}

/**
 * What a preview, a confirmation or a removal is judged against, read by the caller: household.yaml as written (under
 * its lock, for a confirmation in the same hold as the install), and whether an enable, a retry or a disable of an id is
 * under way (`busy`, its words when it is).
 */
export interface InstallContext {
  written: Pick<Household, "plugins" | "houses">;
  busy?: (id: string) => boolean;
}

/**
 * No household.yaml given (tests and tools that add a plugin to a host of their own): nothing is written turned on, so
 * the host alone says whether it is, and an approved copy is never put back. The add's route always passes the file.
 */
const NOTHING_WRITTEN: InstallContext = { written: { houses: [] } };

/** What a confirmed add did: installed off, or its approved code put back while it is turned on (`restored`). */
export interface PluginAdded {
  record: PluginRecord;
  restored: boolean;
}

/** What a preview was made against: checked again at the confirmation. */
interface Staged {
  override: boolean;
  at: number;
  restores: boolean;
  /** What it was shown to take over (`PluginPreview.inherits`, as JSON): a change before the confirmation refuses it. */
  inherits: string;
  /** The record of its id the preview saw (its digest and when it was added), or none. */
  seen?: { digest: string; addedAt: number };
}

export class PluginInstalls {
  private readonly now: () => number;
  /** What each staging copy was previewed as (its override, what confirming does), by nonce: only those are confirmed. */
  private readonly staged = new Map<string, Staged>();

  constructor(private readonly deps: PluginInstallsDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The manifest of a staged copy, valid for this Household, its names its own; refuses an id that is on. */
  private check(dir: string, override: boolean): PluginManifest {
    const problems = scanPluginFolder(dir);
    if (problems.length) throw new HouseholdError(`refused: ${scanLine(problems[0]!)}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ""}`);
    const { host } = this.deps;
    const manifest = host.validate(parseManifestText(readPluginManifest(dir)), false, override);
    const entry = join(dir, manifest.entry.daemon);
    const found = lstatSync(entry, { throwIfNoEntry: false });
    if (!found?.isFile()) throw new HouseholdError(`its entry ${manifest.entry.daemon} is not a file in its folder`);
    // Its skills' files, as data (never transpiled, never imported): what they may hold, checked on this copy.
    const skills = pluginSkillsProblem(dir, manifest.guest?.skills ?? []);
    if (skills) throw new HouseholdError(`refused: ${skills}`);
    if (host.isBundled(manifest.id) && !override) throw new HouseholdError(`plugin ${manifest.id} is built into Household: add it with --override to replace it`);
    if (!host.isBundled(manifest.id) && override) throw new HouseholdError(`--override replaces a plugin built into Household, and ${manifest.id} is none`);
    const finishing = host.stillTurningOff?.(manifest.id);
    if (finishing) throw new HouseholdError(finishing);
    if (host.isOn(manifest.id)) throw new HouseholdError(`plugin ${host.label(manifest.id)} is on: turn it off, then add it again`);
    const clash = host.nameClash(manifest, host.installed());
    if (clash) throw new HouseholdError(`refused: ${clash}`);
    return manifest;
  }

  /**
   * Whether `id` is off for good (written off, applied, nothing under way), else why not, in the owner's words, `then`
   * what they do once it is (running and turning off are `check`'s and `remove`'s own refusals).
   */
  private notOff(id: string, context: InstallContext, then: string): string | undefined {
    const { host } = this.deps;
    const label = host.label(id);
    const raw = context.written.plugins && Object.hasOwn(context.written.plugins, id) ? context.written.plugins[id] : undefined;
    // An id Household doesn't know yet (a first add): its section is edited in household.yaml, `disable` knows no such plugin.
    const known = host.knows(id);
    let enabled: boolean | undefined;
    try { enabled = pluginSection(raw).enabled; } catch (error) {
      return known
        ? `plugin ${label}: ${(error as Error).message}, so whether it is turned on can't be told: turn it off (\`house plugin disable ${id}\`, which writes it), then ${then}`
        : `plugin ${id}: ${(error as Error).message}: fix or remove plugins.${id} in household.yaml, then ${then}`;
    }
    if (context.busy?.(id)) return `plugin ${label} is being turned on or off right now: once \`house plugin ls\` shows it settled, ${then}`;
    if (enabled === true && !known) return `household.yaml turns on a plugin named ${id} (plugins.${id}.enabled: true), which would start it at the next reload: set it to false or remove it, then ${then}`;
    const off = `turn it off first (\`house plugin disable ${id}\`), then ${then}`;
    if (enabled === true) {
      if (host.isOn(id)) return `plugin ${label} is on: ${off}`;
      return host.list().find((each) => each.id === id)?.state === "failed"
        ? `plugin ${label} is failed (\`house plugin ls\` says why) but still turned on: ${off}`
        : `plugin ${label} is turned on, though not running now: ${off}`;
    }
    // Written off (or never turned on), but not applied yet: still wanted, or failed for a broken section, as last
    // reconciled, or holding what a failure left. Its owner's off cancels what waits on it once applied: never replaced
    // before that, or what it holds would be lost with its entry.
    const view = host.list().find((each) => each.id === id);
    if (view?.source === "local" && (host.isTurnedOn(id) || host.holdsFailureWork(id))) return `plugin ${label} is turned off in household.yaml, but that isn't applied yet: once \`house plugin ls\` shows it off, ${then}`;
    // Household's own of the id, an `--override` to be added in its place: failed while still wanted (on by default, no
    // switch written), or holding what its failure left. One an older Household's local copy keeps from starting (it
    // never ran, and its section can't be written) is not: that copy is what an override replaces. A built-in off, or
    // wanted and not failed (its replacement starts off whatever its default), is let in.
    if (view?.source === "bundled" && !host.legacyBlocked(id) && ((view.state === "failed" && host.isTurnedOn(id)) || host.holdsFailureWork(id))) {
      if (enabled === false || !host.isTurnedOn(id)) return `Household's own ${label} is turned off in household.yaml, but that isn't applied yet: once \`house plugin ls\` shows it off, ${then}`;
      return view.state === "failed"
        ? `Household's own ${label} is failed (\`house plugin ls\` says why) but still turned on: ${off}`
        : `Household's own ${label} is turned on, though not running now: ${off}`;
    }
    return undefined;
  }

  /**
   * Whether installing a copy of `id` with `digest` puts back its approved code while it is turned on (true), or installs
   * it off (false); refused while it is turned on otherwise.
   */
  private restores(id: string, digest: string, override: boolean, context: InstallContext): boolean {
    const turnedOn = this.notOff(id, context, "add it again");
    if (!turnedOn) return false;
    const record = this.deps.records.get(id);
    const missing = !existsSync(join(pluginsDir(this.deps.stateDir), id));
    const codeMissing = this.deps.host.codeMissing(id) && missing;
    // The same installation (its record, not removed), the same approved bytes, the same --override, failed by the host
    // because its copy is missing and the folder still absent, written turned on (not broken, nothing under way): not
    // running and not turning off (`check` refused those already).
    const raw = context.written.plugins?.[id];
    const writtenOn = raw !== null && typeof raw === "object" && !Array.isArray(raw) && (raw as { enabled?: unknown }).enabled === true;
    if (record && codeMissing && writtenOn && !context.busy?.(id) && record.digest === digest && record.override === override) return true;
    throw new HouseholdError(`${turnedOn}${record && codeMissing && writtenOn ? ` (while it is turned on, only the code you approved, digest ${record.digest}${record.override ? ", with --override" : ""}, can be put back)` : ""}`);
  }

  /** What a plugin of `manifest`'s id leaves it, and whom it decides about (`PluginPreview.inherits`); none when nothing. */
  private inherits(manifest: PluginManifest, replacing: boolean, household: InstallContext["written"]): PluginPreview["inherits"] {
    const raw = household?.plugins && Object.hasOwn(household.plugins, manifest.id) ? household.plugins[manifest.id] : undefined;
    const section = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).settings : undefined;
    const settings = section && typeof section === "object" && !Array.isArray(section) ? Object.keys(section).slice(0, 50).map((name) => name.slice(0, 40)) : [];
    const removed = this.deps.records.removedRecords?.().some((each) => each.id === manifest.id) ?? false;
    const keeps = manifest.data?.keeps ?? (manifest.data?.tables?.length || manifest.grants.includes("storage") || manifest.provides.botData === true ? "its data" : undefined);
    const data = keeps && (replacing || removed || this.deps.host.isBundled(manifest.id)) ? keeps : undefined;
    const ownerPlatforms = (manifest.provides.platforms ?? []).map((platform) => ({ platform, owners: (household?.houses ?? []).reduce((sum, house) => sum + house.people.owners.filter((owner) => owner.platform === platform).length, 0) })).filter((each) => each.owners > 0);
    return settings.length || data || ownerPlatforms.length ? { settings, ...(data ? { data } : {}), ownerPlatforms } : undefined;
  }

  /**
   * Copies `folder` into staging and shows what it is: refused when it overlaps a folder a bot can write or Household's
   * own, when the copy does not pass the scan or its manifest is not valid, or when a plugin of its id is turned on
   * (`context`) but for its approved code put back.
   */
  async preview(folder: string, override = false, context: InstallContext = NOTHING_WRITTEN): Promise<PluginPreview> {
    const staging = stagingDir(this.deps.stateDir);
    sweepStaging(staging, this.now());
    if (!folder.startsWith("/")) throw new HouseholdError("give the plugin's folder as an absolute path");
    if (!existsSync(folder)) throw new HouseholdError("no such folder");
    // Resolved once: the folder checked is the folder copied, whatever its path's links do meanwhile.
    let real: string;
    try { real = realpathSync(folder); } catch { throw new HouseholdError("that folder cannot be read"); }
    const overlap = sourceOverlap(real, await this.deps.guarded());
    if (overlap) throw new HouseholdError(overlap);
    const { nonce, dir } = stagePluginCopy(real, staging);
    try {
      const manifest = this.check(dir, override);
      const digest = digestPluginFolder(dir);
      const warnings = [
        "a plugin runs as Household and could read every secret it holds: add only code you trust as much as Household itself",
        ...(override ? [OVERRIDE_WARNING] : []),
        ...(manifest.unstable ? [`it brings a messenger made for Household ${manifest.engines?.household ?? "of this version"} only: its channels may offer bots tools, a part of the contract not frozen yet`] : []),
      ];
      const restores = this.restores(manifest.id, digest, override, context);
      const old = this.deps.records.get(manifest.id);
      const outbound = (manifest.outbound ?? []).map(formatOutboundEntry);
      const envNames = (each: PluginManifest | undefined) => [...new Set((each?.provides.harnesses ?? []).flatMap((harness) => harness.envNames))];
      const oldManifest = old ? this.deps.host.manifestOf(manifest.id) : undefined;
      const inherits = this.inherits(manifest, old !== undefined, context.written);
      this.staged.set(nonce, { override, at: this.now(), restores, inherits: JSON.stringify(inherits ?? null), ...(old ? { seen: { digest: old.digest, addedAt: old.addedAt } } : {}) });
      return {
        nonce, digest,
        manifest: { id: manifest.id, label: manifest.label, version: manifest.version, description: manifest.description, engines: manifest.engines?.household ?? "" },
        grants: manifest.grants.map((grant) => ({ grant, words: grantWords(grant, grantNamesOf(manifest)) })),
        outbound,
        warnings,
        ...(old ? { replaces: { version: old.version, digest: old.digest, grants: old.grants, outbound: old.outbound ?? [], newHosts: outbound.filter((host) => !(old.outbound ?? []).includes(host)), newEnvNames: old.digest === digest ? [] : envNames(manifest).filter((name) => !envNames(oldManifest).includes(name)) } } : {}),
        ...(restores ? { restores: true as const } : {}),
        ...(inherits ? { inherits } : {}),
      };
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Installs the staged copy `nonce` the owner confirmed by its `digest`: digested and checked again, then moved into
   * place (a local plugin of its id that is off replaced, or one turned on whose approved copy is missing), recorded.
   * Refused when what the preview was made against changed meanwhile: the record of its id, what confirming does, what
   * it takes over; and a put-back the client did not `acknowledge` (an older house command, which would say "off").
   * `context.written` is read in the same hold of the config's lock as this runs in (the caller's), on the reload queue.
   */
  confirm(nonce: string, digest: string, context: InstallContext = NOTHING_WRITTEN, acknowledged = false): PluginAdded {
    const staged = /^[0-9a-f]{32}$/.test(nonce) ? this.staged.get(nonce) : undefined;
    const dir = join(stagingDir(this.deps.stateDir), nonce);
    if (!staged || !existsSync(dir) || this.now() - staged.at > 10 * 60_000) {
      this.staged.delete(nonce);
      throw new HouseholdError("that preview is gone (they last 10 minutes): run `house plugin add` again");
    }
    this.staged.delete(nonce);
    try {
      if (digestPluginFolder(dir) !== digest) throw new HouseholdError("the copy is not the one you were shown: run `house plugin add` again");
      const manifest = this.check(dir, staged.override);
      const restored = this.restores(manifest.id, digest, staged.override, context);
      const now = this.deps.records.get(manifest.id);
      const inherits = JSON.stringify(this.inherits(manifest, now !== undefined, context.written) ?? null);
      if (now?.digest !== staged.seen?.digest || now?.addedAt !== staged.seen?.addedAt || restored !== staged.restores || inherits !== staged.inherits) {
        throw new HouseholdError(`plugin ${this.deps.host.label(manifest.id)} changed since you were shown it (added, removed, turned on or off, or its settings): run \`house plugin add\` again`);
      }
      if (restored && !acknowledged) throw new HouseholdError(`plugin ${this.deps.host.label(manifest.id)}: this puts back its code while it is turned on, so it starts at the next reload, which this \`house\` command can't tell you: update \`house\` to this Household's version, then add it again`);
      const target = join(pluginsDir(this.deps.stateDir), manifest.id);
      if (existsSync(target)) {
        const aside = join(stagingDir(this.deps.stateDir), `${nonce}-replaced`);
        renameSync(target, aside);
        rmSync(aside, { recursive: true, force: true });
      }
      renameSync(dir, target);
      const record = { id: manifest.id, version: manifest.version, digest, grants: manifest.grants, override: staged.override, addedAt: this.now(), botData: manifest.provides.botData === true, ...(manifest.outbound?.length ? { outbound: manifest.outbound.map(formatOutboundEntry) } : {}), ...(manifest.provides.connectors?.length ? { connectors: [...manifest.provides.connectors] } : {}), ...(manifest.provides.harnesses?.length ? { harnesses: manifest.provides.harnesses.map((harness) => harness.name) } : {}) };
      this.deps.records.put(record);
      // Its kinds are its alone from now on: no other row (a removed plugin's) names them any more (D15).
      if (record.connectors?.length) this.deps.records.claimConnectors?.(record.id, record.connectors);
      this.deps.host.installedLocal(record);
      return { record, restored };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Removes a local plugin's code (it must be off, as `context` and the host say): its record and its data are kept. */
  remove(id: string, context: InstallContext = NOTHING_WRITTEN): void {
    const record = this.deps.records.get(id);
    if (!record) throw new HouseholdError(`no local plugin ${id}: \`house plugin ls\` lists them`);
    // Still turning off: one id never runs two generations at once, and its finish keeps its entry (p6-design.md §4.7).
    const finishing = this.deps.host.stillTurningOff?.(id);
    if (finishing) throw new HouseholdError(finishing);
    // Turned on (running, failed and tried again at each start, written on, an off not applied yet, or one under way):
    // turned off first, so nothing asks for code that is gone. Said as it is: a failed one is not "on".
    if (this.deps.host.isOn(id)) throw new HouseholdError(`plugin ${this.deps.host.label(id)} is on: turn it off first (\`house plugin disable ${id}\`), then remove it`);
    // A copy the host doesn't run in place of Household's own of its id (an older Household's, added without
    // --override): never started, whatever that one's section says, so nothing more to check.
    const turnedOn = this.deps.host.list().find((each) => each.id === id)?.source === "local" ? this.notOff(id, context, "remove it") : undefined;
    if (turnedOn) throw new HouseholdError(turnedOn);
    rmSync(join(pluginsDir(this.deps.stateDir), id), { recursive: true, force: true });
    this.deps.records.markRemoved(id, this.now());
    this.deps.host.removedLocal(id);
  }
}
