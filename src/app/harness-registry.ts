import type { AgentAdapter } from "../core/agent";
import { byHarnessName, knownAgents, type Agents, type InstalledHarness } from "./agents";
import { liveMap } from "./kinds";
import { bundledHarnesses, bundledPlugins, type BundledPlugin } from "./plugins";

/*
 * The harnesses a running Household knows (p6-design.md §2.7): core's built-in adapters, and the harnesses of the
 * plugins on (grant `harness`), as they are at each call. A plugin turned off takes its harnesses with it: its bots
 * read as needing that plugin (`offHarness`), their fields opaque until it is on again. One per daemon, given to what
 * parses the config and to placement, as the channel registry is.
 */

/** What the plugin host tells the registry: the plugins' harnesses on now, as adapters, and every installed one's. */
export interface HarnessSource {
  /** The composed adapters of the harnesses whose plugin is on (each the same object while its activation lives). */
  adapters(): ReadonlyMap<string, AgentAdapter>;
  /** Every installed plugin's harnesses, on or off. */
  installed(): readonly InstalledHarness[];
}

export class HarnessRegistry {
  private source: HarnessSource | undefined;
  private readonly offline: readonly InstalledHarness[];

  /** `core`: the built-in adapters (`knownAgents`); `bundled`: the plugins Household ships, read until the host attaches. */
  constructor(private readonly core: ReadonlyMap<string, AgentAdapter> = knownAgents(), bundled: readonly BundledPlugin[] = bundledPlugins()) {
    this.offline = bundledHarnesses(bundled);
  }

  /** The plugin host's harnesses from now on. */
  attach(source: HarnessSource): void {
    this.source = source;
  }

  /**
   * Core's adapters and the plugins' on, by name (a plugin's never replaces one of core's: its name is refused at its
   * check).
   */
  private merged(): ReadonlyMap<string, AgentAdapter> {
    const extra = this.source?.adapters();
    if (!extra?.size) return this.core;
    const all = new Map(this.core);
    for (const [name, adapter] of extra) if (!all.has(name)) all.set(name, adapter);
    return byHarnessName(all);
  }

  /** Every installed plugin's harnesses, on or off (the bundled ones' as their manifests say, until the host attaches). */
  readonly installed = (): readonly InstalledHarness[] => this.source?.installed() ?? this.offline;

  /** The live map placement and the config check read: one object, whatever it holds now. */
  readonly agents: Agents = Object.assign(liveMap(() => this.merged()), { installed: this.installed });

  /** The adapter of harness `name` while it can run (core's, or its plugin on); undefined otherwise. */
  described(name: string): AgentAdapter | undefined { return this.merged().get(name); }

  /**
   * Whether `agent`, as a placement holds it, is the harness running now (`RecoverFacts.harnessActive`): core's own
   * always; a plugin's only while the very run it was made by is on (not after its end, nor a later run's).
   */
  active(agent: AgentAdapter): boolean { return this.described(agent.name) === agent; }

  /** The plugin `name` is a harness of, installed on or off; undefined for core's or nobody's. */
  owner(name: string): InstalledHarness | undefined { return this.installed().find((each) => each.name === name); }
}
