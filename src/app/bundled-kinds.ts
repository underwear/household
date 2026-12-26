import type { MessengerDescription } from "../core/messenger";
import { validateManifest, type ManifestHarness, type PluginManifest } from "../core/plugin-manifest";
import { bundledWanted } from "./harness-images";
import type { Described, DescribedHarness, DescribedKind, HouseholdPlugin } from "../core/plugin";
import type { HarnessFacts } from "../core/agent";
import { declaredKeyEnv, describedHarnessProblem } from "../core/harness-contract";
import { byHarnessName, knownAgents, knownCredentialSources, type HarnessMap, type InstalledHarness } from "./agents";
import { liveMap } from "./kinds";
import { harnessFacts } from "./plugin-harnesses";
import { channelName, channelSecrets, type ChannelKinds } from "../core/channels";
import type { House } from "../core/household";
import { redactValues, sanitizeDescription } from "../core/redact";
import { SOURCE_MARKER } from "../core/secrets";
import type { ChannelRegistry } from "./kinds";
import { legacyContext, pluginLib } from "./plugin-host";
import { bundledHarnesses, bundledManifest, bundledPlugins, LEGACY_GRANTS, type BundledPlugin } from "./plugins";
import { pluginWantedOn } from "./harness-images";
import { VERSION } from "./version";

/*
 * What the bundled plugins describe, for what reads household.yaml with no daemon to ask (the CLI's own reads and
 * edits, `house doctor`): the kinds, platforms and kept switches of each one the config wants on (`plugins.<id>.enabled`,
 * else its manifest's default), and for each one off, which names it would bring. `describe(lib)` is static (no ctx, no
 * IO) and a bundled plugin is Household's own code, so it runs here as it is; a local plugin's code runs only in the
 * daemon, after its checks. One whose manifest or describe fails is left out: its names read as of a plugin not on.
 */

/** A bundled plugin as read here: its id and label, whether the config wants it on, and what it describes when it is. */
export interface BundledRead {
  id: string;
  label: string;
  on: boolean;
  /** Its names (H1): the kinds, platforms and switches it provides, on or off. */
  kinds: string[];
  platforms: string[];
  switches: string[];
  /** Its harnesses as its manifest provides them (checked): what core knows of them on or off. */
  harnesses?: ManifestHarness[];
  described?: Described;
  /**
   * Not working (the daemon would have it failed, or has): its section in household.yaml cannot be read, or, wanted on,
   * its code would not load or describe itself. `problem`: why, in the owner's words.
   */
  failed?: true;
  problem?: string;
}

/**
 * Reads the bundled plugins against the config's `plugins` sections. `blocked`: those that can't start whatever their
 * section says, with why (`legacyBlocks`, as the daemon decides): not working, their section not read. `settings` false:
 * their settings not judged (`bundledWanted`: a running Household's state says).
 */
export async function readBundled(sections: Readonly<Record<string, unknown>> | undefined, bundled: readonly BundledPlugin[] = bundledPlugins(), blocked: ReadonlyMap<string, string> = new Map(), settings = true): Promise<BundledRead[]> {
  const out: BundledRead[] = [];
  for (const each of bundled) {
    let manifest: PluginManifest;
    try {
      const own = (each.manifest as { household?: { id?: unknown } } | undefined)?.household?.id;
      const legacy = typeof own === "string" && Object.hasOwn(LEGACY_GRANTS, own) ? LEGACY_GRANTS[own] : undefined;
      // Validated with everything it keeps from before (its tables, switches, context tag, environment), as the host
      // validates it: without its tag, memory's manifest (its `household-memory` context) would be refused, and its
      // switch read as none this Household has.
      manifest = validateManifest(each.manifest, { version: VERSION, reservedIds: new Set(), bundled: true, ...legacyContext(legacy, true) });
    } catch { continue; }
    // A section that cannot be read, or settings its manifest refuses, fail the plugin (the daemon's rule): not working,
    // never off.
    const { on, problem } = bundledWanted(sections && Object.hasOwn(sections, manifest.id) ? sections[manifest.id] : undefined, manifest, blocked.get(manifest.id), settings);
    const provides = manifest.provides;
    const read: BundledRead = {
      id: manifest.id, label: manifest.label, on,
      kinds: provides.channelKinds ?? [], platforms: provides.platforms ?? [], switches: [...(provides.switch ? [manifest.id] : []), ...(provides.features ?? [])], harnesses: provides.harnesses ?? [],
      ...(problem === undefined ? {} : { failed: true as const, problem }),
    };
    if (on) {
      try {
        const module = (await each.load()) as HouseholdPlugin;
        if (typeof module?.describe === "function") read.described = module.describe(pluginLib());
      } catch { read.on = false; read.failed = true; read.problem = "its code would not load"; }
    }
    out.push(read);
  }
  return out;
}

/** The longest a plugin's doctor finding may be, as it is shown. */
const DOCTOR_FINDING_MAX = 300;

/**
 * What the bundled plugins on say of their own kinds' channels in `house` doctor (`DescribedKind.doctor`): each one's
 * check run on the config alone, wrapped as a plugin's code is: told no secret, answering at once with one line or
 * nothing, its words made plain, cut short and redacted of the channel's secret fields, the channel and its workspace
 * named in front by core. One that throws or answers otherwise is said as the plugin's, never stops the doctor.
 */
export function pluginDoctorFindings(read: readonly BundledRead[], houses: readonly House[], kinds: ChannelKinds): string[] {
  const out: string[] = [];
  for (const plugin of read) {
    if (!plugin.on) continue;
    for (const kind of plugin.described?.messenger?.kinds ?? []) {
      const doctor = (kind as DescribedKind).doctor;
      if (typeof doctor !== "function") continue;
      const secret = new Set(["token", ...(kind.spec.fields ?? []).filter((field) => field.secret).map((field) => field.key)]);
      for (const house of houses) for (const channel of house.channels) {
        if (channel.kind !== kind.spec.kind || channel.unavailable) continue;
        const name = channelName(kinds, channel);
        const where = `channel ${name} of workspace ${house.name}`;
        const fields = Object.fromEntries(Object.entries(channel.fields ?? {}).filter(([key]) => !secret.has(key)));
        // A chat its kind marks secret (an endpoint's path, say) is told as nothing, and redacted like the rest.
        const secretChat = kind.spec.chat.secret === true;
        const secrets = [...channelSecrets(kinds, channel).map(([, value]) => value), ...(secretChat ? [channel.chat] : [])].filter((value) => value.length >= 4);
        let said: unknown;
        try {
          said = doctor.call(kind, { name, chat: secretChat ? "" : channel.chat, workspace: house.name, fields: structuredClone(fields), owners: house.people.owners.filter((owner) => plugin.platforms.includes(owner.platform)).map(({ platform, id }) => ({ platform, id })) });
        } catch {
          out.push(`${where}: plugin ${plugin.label} could not check it (its doctor check failed)`);
          continue;
        }
        if (said === undefined) continue;
        // An answer that is a promise is no answer: one that rejects later is caught here, never left unhandled.
        try { if (typeof (said as { then?: unknown }).then === "function") (said as Promise<unknown>).then(undefined, () => {}); } catch { /* a getter that throws: no answer either */ }
        if (typeof said !== "string") { out.push(`${where}: plugin ${plugin.label} could not check it (its doctor check must answer at once, with a line or nothing)`); continue; }
        const line = sanitizeDescription(redactValues(said, secrets), DOCTOR_FINDING_MAX);
        if (line) out.push(`${where}: ${line}`);
      }
    }
  }
  return out;
}

/** The messengers the bundled plugins on describe, as a channel registry takes them. */
export const describedMessengers = (read: readonly BundledRead[]): MessengerDescription[] =>
  read.flatMap(({ described }) => (described?.messenger ? [{ platforms: described.messenger.platforms, kinds: described.messenger.kinds.map((kind) => ({ spec: kind.spec, schema: kind.schema as MessengerDescription["kinds"][number]["schema"], checks: kind.checks ?? {} })) }] : []));

/** The plugin not on (off, or not working) whose name of `what` this is (`PluginHost.offOwner`'s offline twin). */
export function offBundled(read: readonly BundledRead[], what: "switch" | "kind" | "platform", name: string): { id: string; label: string; failed?: true; problem?: string } | undefined {
  const found = read.find((each) => !each.on && (what === "switch" ? each.switches : what === "kind" ? each.kinds : each.platforms).includes(name));
  return found ? { id: found.id, label: found.label, ...(found.failed ? { failed: true as const } : {}), ...(found.problem === undefined ? {} : { problem: found.problem }) } : undefined;
}

/**
 * The CLI's channel registry with the bundled plugins the config wants on (their kinds and platforms known, as the
 * daemon knows them), and the plugin each kind of one off needs. The config is read once first, with core's kinds only,
 * for its `plugins` sections; a config that cannot be read leaves the registry as it was (the caller's read says why).
 */
export async function attachBundled(registry: ChannelRegistry, sections: () => Promise<Readonly<Record<string, unknown>> | undefined>, bundled: readonly BundledPlugin[] = bundledPlugins(), blocked: () => ReadonlyMap<string, string> = () => new Map()): Promise<BundledRead[]> {
  let read: BundledRead[];
  try { read = await readBundled(await sections(), bundled, blocked()); } catch { return []; }
  const messengers = describedMessengers(read);
  registry.attach({ described: () => messengers, messengers: () => new Map(), needs: (kind) => offBundled(read, "kind", kind) });
  return read;
}

/** A described function threw as core checked it: the check's words, never what the plugin's error says. */
const CHECK_FAILED = "a check it gave failed";

/**
 * The harnesses daemonless code judges with (p6-design.md A.2.3): core's built-ins' facts, and for each bundled plugin
 * `read` has on, each harness it describes, checked as the daemon checks it (`describedHarnessProblem`, against its
 * manifest entry and core's sources by id) and made into facts by the daemon's own maker (`harnessFacts`), its markers
 * resolved by source id. Its functions run as they are (a bundled plugin is Household's code, its describe static), a
 * throw in one caught by the same wrappers as in the daemon. A plugin whose describe fails the check reads as failed,
 * with the check's words. `installed()`: every bundled harness from its manifest, on or off, failed with why. No driver:
 * nothing here can launch or talk to a bot, and a local plugin's harness (an override included) is not read here (its
 * code runs only in the daemon): the bundled one's stands for it.
 */
export function describedHarnesses(read: readonly BundledRead[], bundled: readonly BundledPlugin[] = bundledPlugins(), core: HarnessMap = knownAgents()): HarnessMap<HarnessFacts> {
  const sources = knownCredentialSources();
  const reaches = new Map(sources.map((source) => [source.id, source.harness]));
  const markers = new Map(sources.map((source) => [source.id, source.marker]));
  const facts = new Map<string, HarnessFacts>(core);
  const failed = new Map<string, string>();
  const on = read.filter((plugin) => plugin.on && !plugin.failed);
  // What a plugin's literals may not look like, as the daemon has it: every installed harness's key kinds (core's, and the
  // others described here), the sources' markers and plugin sources' (`household-source:`: a value starting with it holds
  // `household` and so reads as a placeholder, never a literal; listed so this check stays the daemon's, word for word).
  const kindsOf = (plugin: BundledRead) => (plugin.described?.harnesses ?? []).flatMap((harness) => (Array.isArray(harness?.keys) ? harness.keys.flatMap((kind) => (typeof kind?.match?.prefix === "string" ? [kind.match] : [])) : []));
  for (const plugin of on) {
    const described: unknown = plugin.described?.harnesses;
    const provided = plugin.harnesses ?? [];
    if (described === undefined && provided.length === 0) continue;
    const list = Array.isArray(described) ? described as DescribedHarness[] : [];
    const names = list.map((harness) => harness?.name);
    if (names.length !== provided.length || !provided.every((harness) => names.filter((name) => name === harness.name).length === 1)) { failed.set(plugin.id, "the harnesses it describes are not the ones its manifest provides"); continue; }
    const known = { kinds: [...[...core.values()].flatMap((agent) => agent.keys.map((kind) => kind.match)), ...on.filter((other) => other !== plugin).flatMap(kindsOf)], markers: [...sources.map((source) => source.marker.prefix), SOURCE_MARKER] };
    const made = new Map<string, HarnessFacts>();
    let problem: string | undefined;
    for (const harness of list) {
      const manifest = provided.find((each) => each.name === harness.name)!;
      const declared = declaredKeyEnv();
      try {
        problem = describedHarnessProblem(harness, manifest, reaches, declared, known);
        if (!problem) made.set(harness.name, harnessFacts(harness, manifest, (id) => markers.get(id), declared));
      } catch { problem = `its harness ${manifest.name}: ${CHECK_FAILED}`; }
      if (problem) break;
    }
    if (problem) { failed.set(plugin.id, problem); continue; }
    // A plugin's harness never replaces one of core's (the daemon refuses its name).
    for (const [name, each] of made) if (!facts.has(name)) facts.set(name, each);
  }
  const installed = bundledHarnesses(bundled).map((harness): InstalledHarness => {
    const plugin = read.find((each) => each.id === harness.plugin);
    const problem = failed.get(harness.plugin) ?? plugin?.problem;
    const broken = failed.has(harness.plugin) || plugin?.failed === true;
    return { ...harness, on: !broken && plugin?.on === true && facts.has(harness.name), ...(broken ? { failed: true, ...(problem ? { problem } : {}) } : {}) };
  });
  return Object.assign(byHarnessName(facts), { installed: () => installed });
}

/**
 * The harness facts one CLI process judges with, filled once by its one read of the bundled plugins (`withPlugins`,
 * cli/main.ts). Read before it is filled is a programming error (a check that ran before the read), never a judgement
 * with core's harnesses alone.
 */
export class HarnessHolder {
  private facts: HarnessMap<HarnessFacts> | undefined;

  fill(facts: HarnessMap<HarnessFacts>): void { this.facts = facts; }

  get filled(): boolean { return this.facts !== undefined; }

  private current(): HarnessMap<HarnessFacts> {
    if (!this.facts) throw new Error("the harnesses were read before the bundled plugins were (await withPlugins first)");
    return this.facts;
  }

  /** The facts as a live map: every read goes to what the one read filled. */
  readonly agents: HarnessMap<HarnessFacts> = Object.assign(liveMap(() => this.current()), { installed: () => this.current().installed?.() ?? [] });
}

/**
 * Whether household.yaml's `sections` want the plugin that provides harness `name` on (one no bundled plugin provides:
 * nothing to say, so yes). Setup's check of the very config it edits (`EditOptions.precondition`): an off written there
 * by an edit that committed first counts at once, before any registry hears of it.
 */
export function harnessWantedIn(sections: Readonly<Record<string, unknown>> | undefined, name: string, bundled: readonly BundledPlugin[] = bundledPlugins()): boolean {
  const plugin = bundledHarnesses(bundled).find((each) => each.name === name)?.plugin;
  return plugin === undefined || pluginWantedOn(sections, bundled, bundledManifest)(plugin) === true;
}
