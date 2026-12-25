import type { MessengerDescription } from "../core/messenger";
import { pluginSection, validateManifest, type PluginManifest } from "../core/plugin-manifest";
import type { Described, DescribedKind, HouseholdPlugin } from "../core/plugin";
import { channelName, channelSecrets, type ChannelKinds } from "../core/channels";
import type { House } from "../core/household";
import { redactValues, sanitizeDescription } from "../core/redact";
import type { ChannelRegistry } from "./kinds";
import { pluginLib } from "./plugin-host";
import { bundledPlugins, LEGACY_GRANTS, type BundledPlugin } from "./plugins";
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
  described?: Described;
  /**
   * Not working (the daemon would have it failed, or has): its section in household.yaml cannot be read, or, wanted on,
   * its code would not load or describe itself. `problem`: why, in the owner's words.
   */
  failed?: true;
  problem?: string;
}

/** Reads the bundled plugins against the config's `plugins` sections. */
export async function readBundled(sections: Readonly<Record<string, unknown>> | undefined, bundled: readonly BundledPlugin[] = bundledPlugins()): Promise<BundledRead[]> {
  const out: BundledRead[] = [];
  for (const each of bundled) {
    let manifest: PluginManifest;
    try {
      const own = (each.manifest as { household?: { id?: unknown } } | undefined)?.household?.id;
      const legacy = typeof own === "string" && Object.hasOwn(LEGACY_GRANTS, own) ? LEGACY_GRANTS[own] : undefined;
      // Validated with everything it keeps from before (its tables, switches, context tag, environment), as the host
      // validates it: without its tag, memory's manifest (its `household-memory` context) would be refused, and its
      // switch read as none this Household has.
      manifest = validateManifest(each.manifest, { version: VERSION, reservedIds: new Set(), bundled: true, ...(legacy?.features ? { legacyFeatures: legacy.features } : {}), ...(legacy?.tables ? { legacyTables: legacy.tables } : {}), ...(legacy?.tag ? { legacyTag: legacy.tag } : {}), ...(legacy?.env ? { legacyEnv: legacy.env } : {}) });
    } catch { continue; }
    let on: boolean;
    let problem: string | undefined;
    // A section that cannot be read fails the plugin (the daemon's rule, plugin-host `wants`): not working, never off.
    try { on = pluginSection(sections && Object.hasOwn(sections, manifest.id) ? sections[manifest.id] : undefined).enabled ?? manifest.defaultEnabled; } catch (error) { on = false; problem = (error as Error).message; }
    const provides = manifest.provides;
    const read: BundledRead = {
      id: manifest.id, label: manifest.label, on,
      kinds: provides.channelKinds ?? [], platforms: provides.platforms ?? [], switches: [...(provides.switch ? [manifest.id] : []), ...(provides.features ?? [])],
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
export async function attachBundled(registry: ChannelRegistry, sections: () => Promise<Readonly<Record<string, unknown>> | undefined>, bundled: readonly BundledPlugin[] = bundledPlugins()): Promise<BundledRead[]> {
  let read: BundledRead[];
  try { read = await readBundled(await sections(), bundled); } catch { return []; }
  const messengers = describedMessengers(read);
  registry.attach({ described: () => messengers, messengers: () => new Map(), needs: (kind) => offBundled(read, "kind", kind) });
  return read;
}
