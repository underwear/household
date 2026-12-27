import { existsSync, lstatSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HouseholdError } from "../core/errors";
import { grantWords, type PluginGrant } from "../core/plugin";
import { formatOutboundEntry } from "../core/outbound";
import { grantNamesOf, parseManifestText, type PluginManifest } from "../core/plugin-manifest";
import { digestPluginFolder, readPluginManifest, scanLine, scanPluginFolder, sourceOverlap, stagePluginCopy, sweepStaging, type GuardedFolder } from "../infra/plugin-sources";
import type { PluginRecord, PluginRecords } from "../infra/plugin-store";
import { pluginSkillsProblem } from "../infra/skill-copy";
import { pluginsDir, stagingDir, type PluginHost } from "./plugin-host";

/*
 * Adding a local plugin (p3-design.md §8, M5), in two steps the owner sees: the folder is copied once into staging
 * (no link followed), and everything shown of it (its manifest, grants and digest, the scan's verdict) comes from that
 * copy. Confirming by that digest moves the same copy into `<stateDir>/plugins/<id>/`: what the owner saw is what is
 * installed, whatever happens to the source meanwhile. A plugin starts off; the owner turns it on.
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
  replaces?: { version: string; digest: string; grants: string[]; outbound: string[]; /** Its hosts the replaced one was not approved for. */ newHosts: string[] };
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

export class PluginInstalls {
  private readonly now: () => number;
  /** What each staging copy was previewed as (its override), by nonce: only those are confirmed. */
  private readonly staged = new Map<string, { override: boolean; at: number }>();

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
   * Copies `folder` into staging and shows what it is: refused when it overlaps a folder a bot can write or Household's
   * own, when the copy does not pass the scan or its manifest is not valid, or when a plugin of its id is on.
   */
  async preview(folder: string, override = false): Promise<PluginPreview> {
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
      const old = this.deps.records.get(manifest.id);
      const outbound = (manifest.outbound ?? []).map(formatOutboundEntry);
      this.staged.set(nonce, { override, at: this.now() });
      return {
        nonce, digest,
        manifest: { id: manifest.id, label: manifest.label, version: manifest.version, description: manifest.description, engines: manifest.engines?.household ?? "" },
        grants: manifest.grants.map((grant) => ({ grant, words: grantWords(grant, grantNamesOf(manifest)) })),
        outbound,
        warnings,
        ...(old ? { replaces: { version: old.version, digest: old.digest, grants: old.grants, outbound: old.outbound ?? [], newHosts: outbound.filter((host) => !(old.outbound ?? []).includes(host)) } } : {}),
      };
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Installs the staged copy `nonce` the owner confirmed by its `digest`: digested and checked again, then moved into
   * place (a local plugin of its id that is off replaced), recorded, off. Resolves to its record.
   */
  confirm(nonce: string, digest: string): PluginRecord {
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
      return record;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Removes a local plugin's code (it must be off): its record and its data are kept. */
  remove(id: string): void {
    const record = this.deps.records.get(id);
    if (!record) throw new HouseholdError(`no local plugin ${id}: \`house plugin ls\` lists them`);
    // Still turning off: one id never runs two generations at once, and its finish keeps its entry (p6-design.md §4.7).
    const finishing = this.deps.host.stillTurningOff?.(id);
    if (finishing) throw new HouseholdError(finishing);
    // On in household.yaml (running, or failed and tried again at each start): turned off first, so nothing asks for
    // code that is gone. Said as it is: a failed one is not "on".
    if (this.deps.host.isOn(id) || this.deps.host.isWanted(id)) {
      const failed = this.deps.host.list().find((each) => each.id === id)?.state === "failed";
      throw new HouseholdError(failed
        ? `plugin ${this.deps.host.label(id)} is failed (\`house plugin ls\` says why) but still turned on: turn it off first (\`house plugin disable ${id}\`), then remove it`
        : `plugin ${this.deps.host.label(id)} is on: turn it off first (\`house plugin disable ${id}\`), then remove it`);
    }
    rmSync(join(pluginsDir(this.deps.stateDir), id), { recursive: true, force: true });
    this.deps.records.markRemoved(id, this.now());
    this.deps.host.removedLocal(id);
  }
}
