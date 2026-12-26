import { join } from "node:path";
import type { GuestSkill } from "../core/plugin-manifest";
import { isSkillName } from "../core/skill-rules";
import { builtinSkills, type BuiltinSkill } from "../infra/house-skills";
import { CORE_SKILL_RULES, GuestSkillsFolder, readPluginSkill, readSkill, SkillRefused, type SkillFiles } from "../infra/skill-copy";

/*
 * The skills bots get from Household (p5-design.md §3.1): one folder core builds in its state folder, `guest/skills/`,
 * from its own skills and each active plugin's, and mounts read-only into every VM that has a skills mount, where the
 * built-in skills were mounted before. Core builds it, never a plugin: on the reload queue, before placement, so a VM
 * made by that reload links what is there now. A plugin's skill never takes a name core's own or another plugin's has.
 * Building it never fails a start or a reload: what cannot be copied is left out with a warning. VMs mount the folder only
 * while it holds every one of Household's own skills as they are and nothing that is no one's now (a plugin turned off
 * whose skills could not be removed): otherwise they mount Household's own skills alone, and plugins' skills are missing.
 */

/** An active plugin's skills, as the host gives them: where its folder is (its digest-checked copy, or the release's). */
export interface PluginSkills {
  id: string;
  label: string;
  /** The plugin's folder its skills' paths are inside. */
  root: string;
  skills: readonly GuestSkill[];
}

/** What `SkillsAssembly` is told of what it can't do: marks status and `house doctor` show (`ProviderHealth`). */
export interface SkillsTrouble {
  degrade(key: string, what: string, reason: string): void;
  recover(key: string): void;
}

export interface SkillsAssemblyDeps {
  /** The folder it builds (`<stateDir>/guest/skills`). */
  root: string;
  /** Household's own skills (`BUILTIN_SKILLS`): what VMs mount when the folder cannot be made. */
  core: string;
  /** The plugins on now whose manifests give skills. */
  plugins(): readonly PluginSkills[];
  log: { info(line: string): void; warn(line: string): void };
  trouble?: SkillsTrouble;
}

/** The mark of the folder itself, and of one plugin's skills. */
const FOLDER_KEY = "skills";
const pluginKey = (id: string) => `skills:${id}`;

export class SkillsAssembly {
  private readonly folder: GuestSkillsFolder;
  /** Whose each skill in the folder is, as the last build placed it: a plugin's id, or none for Household's own. */
  private owners = new Map<string, { id: string; label: string } | undefined>();
  /**
   * The folder holds every one of Household's own skills, each with its digest, and no skill that is no one's now, as the
   * last build or removal left it: VMs mount it only then.
   */
  private usable = false;
  /** The plugins whose skills are marked left out now. */
  private readonly marked = new Set<string>();

  constructor(private readonly deps: SkillsAssemblyDeps) {
    this.folder = new GuestSkillsFolder(deps.root);
  }

  /**
   * What VMs mount at the skills' place: the folder while it is usable and there, else Household's own skills (a mount
   * needs a real folder). Read at each VM's placement.
   */
  source(): string {
    return this.usable && this.folder.exists() ? this.deps.root : this.deps.core;
  }

  /**
   * Builds the folder: Household's own skills, then each active plugin's (by id); each skill whose files changed replaced
   * whole, each that is no one's now removed. Never throws: what fails is said in the log and marked.
   */
  build(): void {
    try {
      this.folder.ensure();
    } catch (error) {
      this.usable = false;
      this.folderTrouble(`the folder could not be made (${(error as Error).message})`);
      return;
    }
    const failed: string[] = [];
    // What the last build or removal put aside (or a copy left halfway) goes now, never in the build that put it there.
    try { this.folder.sweep(); } catch (error) { failed.push(`what was put aside could not be deleted (${(error as Error).message})`); }
    const wanted = new Map<string, { owner?: { id: string; label: string }; skill: SkillFiles }>();
    for (const name of this.coreNames()) {
      try { wanted.set(name, { skill: readSkill(join(this.deps.core, name), CORE_SKILL_RULES) }); }
      catch (error) { this.deps.log.warn(`skills: Household's own skill ${name} is left out: ${error instanceof SkillRefused ? error.message : (error as Error).message}`); }
    }
    let plugins: readonly PluginSkills[] = [];
    try { plugins = [...this.deps.plugins()].sort((a, b) => a.id.localeCompare(b.id)); }
    catch (error) { this.deps.log.warn(`skills: the plugins' skills could not be listed (${(error as Error).message}): only Household's own are given`); }
    const seen = new Set<string>();
    for (const plugin of plugins) {
      seen.add(plugin.id);
      const read = this.readPlugin(plugin, wanted);
      if (typeof read === "string") { this.pluginTrouble(plugin, read); continue; }
      for (const [name, skill] of read) wanted.set(name, { owner: { id: plugin.id, label: plugin.label }, skill });
      if (this.marked.delete(plugin.id)) this.deps.trouble?.recover(pluginKey(plugin.id));
    }
    // A plugin no longer on has nothing left out any more.
    for (const id of [...this.marked]) if (!seen.has(id)) { this.marked.delete(id); this.deps.trouble?.recover(pluginKey(id)); }
    for (const [name, { skill }] of wanted) {
      // Unchanged: left as it is (no gap for a VM looking now). One that can't be written keeps its old copy, if any.
      try { if (this.folder.digestOf(name) !== skill.digest) this.folder.place(name, skill); }
      catch (error) { failed.push(`${name} (${(error as Error).message})`); }
    }
    let entries: string[] = [];
    try { entries = this.folder.entries(); } catch (error) { failed.push(`the folder could not be listed (${(error as Error).message})`); }
    // Everything else in it is no one's now (a plugin turned off, a skill gone): put aside, deleted at the next build.
    for (const name of entries) {
      if (wanted.has(name) || name.startsWith(".")) continue;
      try { this.folder.remove(name); } catch (error) { failed.push(`${name} could not be removed (${(error as Error).message})`); }
    }
    this.owners = new Map([...wanted].map(([name, { owner }]) => [name, owner]));
    const unusable = this.unusableBy(wanted);
    this.usable = unusable.length === 0;
    if (unusable.length) this.folderTrouble(`the folder can't be used: ${[...unusable, ...failed].join("; ")}`);
    else if (failed.length) this.folderTrouble(`some skills could not be written: ${failed.join("; ")}`);
    else this.deps.trouble?.recover(FOLDER_KEY);
  }

  /**
   * What keeps the folder from being mounted, in words: each of Household's own skills not in it as it is (refused, or
   * not written), and each entry still in it that is no one's now (one that could not be removed). None: it is usable.
   */
  private unusableBy(wanted: ReadonlyMap<string, { owner?: unknown; skill: SkillFiles }>): string[] {
    const problems: string[] = [];
    for (const name of this.coreNames()) {
      const skill = wanted.get(name);
      if (!skill || skill.owner) problems.push(`Household's own skill ${name} was refused`);
      else if (this.folder.digestOf(name) !== skill.skill.digest) problems.push(`Household's own skill ${name} is not in it as it is`);
    }
    let entries: string[];
    try { entries = this.folder.entries(); } catch { return [...problems, "it could not be listed"]; }
    for (const name of entries) if (!name.startsWith(".") && !wanted.has(name)) problems.push(`${name}, no one's now, is still in it`);
    return problems;
  }

  /**
   * Plugin `id`'s skills leave the folder (it was turned off or failed: disable step 5). A VM sees them gone at its next
   * start; a link to one dangles until then, which harnesses skip.
   */
  removeOf(id: string): void {
    const failed: string[] = [];
    let label = id;
    for (const [name, owner] of [...this.owners]) {
      if (owner?.id !== id) continue;
      label = owner.label;
      try { this.folder.remove(name); this.owners.delete(name); }
      catch (error) { failed.push(`${name} (${(error as Error).message})`); }
    }
    if (this.marked.delete(id)) this.deps.trouble?.recover(pluginKey(id));
    if (!failed.length) return;
    // What VMs mount must not hold them: Household's own skills alone until a build can remove them.
    this.usable = false;
    this.folderTrouble(`plugin ${label}'s skills could not be removed: ${failed.join("; ")}; the next reload tries again`);
  }

  /** The skills VMs get now, by name, each with its plugin when one gives it. */
  list(): BuiltinSkill[] {
    const source = this.source();
    return builtinSkills(source).map((skill) => {
      const owner = source === this.deps.root ? this.owners.get(skill.name) : undefined;
      return owner ? { ...skill, plugin: { id: owner.id, label: owner.label } } : skill;
    });
  }

  /** Household's own skills' names (its `household-*` folders): never a plugin's. */
  coreNames(): string[] {
    try { return builtinSkills(this.deps.core).map((skill) => skill.name).filter(isSkillName); } catch { return []; }
  }

  /** A plugin's skills read whole, by name; or why they are left out (all of them: a plugin's skills go together). */
  private readPlugin(plugin: PluginSkills, wanted: ReadonlyMap<string, { owner?: { id: string; label: string } }>): Map<string, SkillFiles> | string {
    const read = new Map<string, SkillFiles>();
    for (const skill of plugin.skills) {
      const holder = wanted.get(skill.name);
      if (holder) return `the skill ${skill.name} is ${holder.owner ? `plugin ${holder.owner.label}'s` : "Household's own"}`;
      try { read.set(skill.name, readPluginSkill(plugin.root, skill)); }
      catch (error) { return `its skill ${skill.name}: ${error instanceof SkillRefused ? error.message : "it cannot be read"}`; }
    }
    return read;
  }

  private pluginTrouble(plugin: PluginSkills, why: string): void {
    this.deps.log.warn(`skills: plugin ${plugin.label}'s skills are left out: ${why}`);
    this.marked.add(plugin.id);
    this.deps.trouble?.degrade(pluginKey(plugin.id), `skills of plugin ${plugin.label}`, `${why}, so bots don't get them`);
  }

  private folderTrouble(why: string): void {
    // Usable, a skill of a plugin that could not be written keeps its old copy, or none.
    const fallback = this.source() === this.deps.core ? "VMs get Household's own skills only: plugins' skills are missing" : "VMs get the skills already there";
    this.deps.log.warn(`skills: ${why}: ${fallback}`);
    this.deps.trouble?.degrade(FOLDER_KEY, "bots' built-in skills", `their folder could not be built, so ${fallback}`);
  }
}
