import { MICROSANDBOX_VERSION } from "../infra/microsandbox-runtime";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isHouseFeature } from "../core/house-features";
import { parseManifestText, PLUGIN_ID, pluginSection } from "../core/plugin-manifest";
import { readPluginManifest } from "../infra/plugin-sources";
import { bundledPlugins, type BundledPlugin } from "./plugins";
import { channelName, platformOf } from "../core/channels";
import { sameOwner, type Household } from "../core/household";
import type { ConfigStore } from "../infra/config-store";
import { callControl } from "../infra/control-socket";
import type { Paths } from "../infra/paths";
import { placePets, signedOutLine, type Agents, type PlacedPet } from "./agents";
import type { MessengerSetup } from "./channel-fields";
import { unavailableWords } from "./channels";
import { configWarnings, knownChannelKinds, knownPlatforms, workspaceOwnerProblems } from "./kinds";
import { budgetProblems } from "../core/resources";
import { workspaceProblems } from "../core/workspace-problems";
import { pausedWords } from "../core/resource-state";
import type { StatusReport } from "./daemon";
import { pluginLine, pluginsDir } from "./plugin-host";
import { keptVmLine, leftoverHomeLine, unresolvedHomeLine } from "./deletions";
import { unreadableAgentsLine } from "./agent-records";
import { unreadableApprovalsLine } from "./approval-routes";
import { troubleLine } from "./provider-health";
import { IMAGE_REGISTRY } from "./agent-images";
import { agentImage } from "./pet-plane";
import { VERSION } from "./version";
import { parkedFindings } from "./parked";
import { backupFindings } from "./backup-guard";
import { microvmRuntime, standaloneMsbIsolation } from "./runtime-services";
import { strayErrorsLine } from "./stray-errors";
import { overlapOf, protectedFolderList } from "../infra/volume-folders";
import { defaultMicrosandboxPaths, microsandboxPaths, relocatedMicrosandboxPaths, type MicrosandboxPathOptions } from "../infra/microsandbox-paths";

/** One line of `house doctor`. */
export interface Finding {
  ok: boolean;
  text: string;
  /** Worth a look, not a failure (the check still counts as passed). */
  warning?: true;
}

export interface DoctorDeps {
  paths: Paths;
  config: ConfigStore;
  agents: Agents;
  /** Runs a command: its stdout, or why it failed in `stderr`. */
  run: (command: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  /** Asks the messengers about the configured bots. */
  messengers: Pick<MessengerSetup, "checkBots">;
  /** The released image of an agent's build context, or undefined when it is built here; all are built here when absent. */
  released?: (tag: string, contextDir: string) => Promise<string | undefined>;
  /** The msb to check (`resolveMsbExecutable`, outside the shared folders) unless a test says; none: refused. */
  msb?: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  /** Where msb's config is read from: this process's environment and the platform's files unless a test says. */
  microsandbox?: MicrosandboxPathOptions & { env?: Record<string, string | undefined> };
  /** The system's temporary folder, where an earlier Household's export or import staged its working copy: looked in for one left. */
  systemTmp?: string;
  /** The bundled plugins (the registry's unless a test says): whose switches a workspace's features may name. */
  bundled?: readonly BundledPlugin[];
}

/**
 * The workspace switches of the plugins installed (the bundled ones, and the local copies in the state dir, read as
 * their manifests: no code runs), by id, each with whether the config wants its plugin on. What `house doctor`, with no
 * daemon to ask, knows of a feature name that is no switch of Household's own.
 */
function installedSwitches(stateDir: string, bundled: readonly BundledPlugin[], sections: Readonly<Record<string, unknown>> | undefined): Map<string, { label: string; on: boolean }> {
  const out = new Map<string, { label: string; on: boolean }>();
  const take = (raw: unknown, isBundled: boolean) => {
    const own = raw && typeof raw === "object" ? (raw as { household?: unknown }).household : undefined;
    if (!own || typeof own !== "object") return;
    const { id, label, provides, defaultEnabled } = own as { id?: unknown; label?: unknown; provides?: { switch?: unknown }; defaultEnabled?: unknown };
    if (typeof id !== "string" || !PLUGIN_ID.test(id) || !provides?.switch) return;
    let wanted: boolean | undefined;
    try { wanted = pluginSection(sections && Object.hasOwn(sections, id) ? sections[id] : undefined).enabled; } catch { wanted = false; }
    out.set(id, { label: typeof label === "string" ? label : id, on: wanted ?? (isBundled && defaultEnabled === true) });
  };
  for (const each of bundled) take(each.manifest, true);
  const dir = pluginsDir(stateDir);
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    if (!PLUGIN_ID.test(name)) continue;
    try { take(parseManifestText(readPluginManifest(join(dir, name))), false); } catch { /* not readable: no switch known */ }
  }
  return out;
}

const firstLine = (text: string) => text.split("\n")[0]!.trim();

/**
 * Checks what Household needs, in plain words: Docker (only to build images the release does not publish), openssl, the config (only its owner may read it: it holds
 * the keys and bot tokens; each pet has a key), each configured bot with its messenger (the only network calls), the daemon.
 */
export async function doctor({ paths, config, agents, run, messengers, released, microsandbox = {}, msb = (args) => microvmRuntime(paths).invoke(args), systemTmp, bundled = bundledPlugins() }: DoctorDeps): Promise<Finding[]> {
  const findings: Finding[] = [];
  const built: string[] = [];
  for (const agent of agents.values()) if (!(await released?.(agentImage(agent), agent.imageContext))) built.push(agent.name);
  if (built.length === 0) findings.push({ ok: true, text: `images: release v${VERSION} from ${IMAGE_REGISTRY}, no Docker needed` });
  else {
    const docker = await run(["docker", "info", "--format", "{{.OperatingSystem}}, Docker {{.ServerVersion}}"]);
    findings.push(
      docker.ok
        ? { ok: true, text: `docker: ${docker.stdout}` }
        : { ok: false, text: `docker: not reachable (${firstLine(docker.stderr)}); start OrbStack (or Docker)` },
    );
  }
  // msb run as Household runs it (`MicrosandboxRuntime.invoke`): its one executable, pinned, fenced and isolated; a
  // refusal (no executable outside the shares, folders bots can reach not known, isolation) is the finding.
  const version = await msb(["--version"]).catch((error: Error) => error);
  const expected = `msb ${MICROSANDBOX_VERSION}`;
  if (version instanceof Error) findings.push({ ok: false, text: `microsandbox: ${version.message}` });
  else if (!version.ok || version.stdout.trim() !== expected) findings.push({ ok: false, text: `microsandbox: requires ${MICROSANDBOX_VERSION}; install the pinned runtime` });
  else {
    const ready = await msb(["doctor"]).catch(() => ({ ok: false }));
    findings.push(ready.ok ? { ok: true, text: `microsandbox: ${MICROSANDBOX_VERSION}, virtualization ready` } : { ok: false, text: "microsandbox: virtualization unavailable; run msb doctor (Linux requires /dev/kvm)" });
  }
  findings.push(...microsandboxStorage(microsandbox.env, microsandbox));
  const python = await run(["python3", "--version"]);
  findings.push({ ok: python.ok, text: python.ok ? "python3: ready (skills, instructions and inbox files)" : "python3: required for shared skills, bots' instructions and inbox files" });
  const openssl = await run(["openssl", "version"]);
  findings.push(
    openssl.ok
      ? { ok: true, text: `openssl: ${firstLine(openssl.stdout)}` }
      : { ok: false, text: "openssl: not found; Household makes its certificates with it, install it" },
  );

  const mode = (statSync(paths.configFile, { throwIfNoEntry: false })?.mode ?? 0) & 0o777;
  if (mode & 0o077) findings.push({ ok: false, text: `config: others can read it (mode ${mode.toString(8)}), and it holds keys and bot tokens; chmod 600 ${paths.configFile}` });
  let household: Household | undefined;
  /** By workspace: why its config cannot apply, each line with the workspace a shared bot's problem would go to instead. */
  const cannot = new Map<string, { reason: string; instead?: string }[]>();
  try {
    household = await config.load();
    const { placed: pets, unavailable } = placePets(agents, household, knownChannelKinds());
    const houses = household.houses.map((house) => house.name).join(", ") || "none";
    findings.push({ ok: true, text: `config: valid, workspaces: ${houses}, bots: ${pets.length}${unavailable.length ? ` (and ${unavailable.length} that cannot run)` : ""} (${paths.configFile})` });
    // A workspace whose config cannot apply holds up no other: said on its own (what the daemon did with it, below,
    // replaces this when it runs).
    const problems = workspaceProblems(household.houses, knownChannelKinds());
    for (const house of household.houses) {
      const own = [...workspaceOwnerProblems(knownPlatforms(), house), ...budgetProblems(house)].map((reason) => ({ reason }));
      const found = problems.filter((problem) => problem.house === house.name).map(({ reason, shared }) => ({ reason, ...(shared ? { instead: shared.house } : {}) }));
      const lines = [...own, ...found.filter((each, index) => found.findIndex((other) => other.reason === each.reason) === index)];
      if (!lines.length) continue;
      cannot.set(house.name, lines);
      findings.push({ ok: false, text: cannotApply(house.name, lines.map(({ reason }) => reason)) });
    }
    // Each bot that cannot run as configured holds up nothing else: said on its own, with what it needs.
    for (const { house, pet, state } of unavailable) {
      findings.push({ ok: false, text: `${unavailableBot(house, pet)}${state.needs}: ${state.reason} (one that has run since Household last started keeps its last working model or effort if only those are wrong; otherwise it is stopped, everything of it kept, until this is fixed)` });
    }
    // What this build keeps as written and does not use (pauses nothing): said as the daemon says it.
    const switches = installedSwitches(paths.stateDir, bundled, household.plugins);
    const features = { known: (name: string) => isHouseFeature(name) || switches.get(name)?.on === true, switchOf: (name: string) => { const found = switches.get(name); return found && !found.on ? { label: found.label } : undefined; } };
    for (const text of configWarnings(knownPlatforms(), agents, household, features)) findings.push({ ok: true, warning: true, text });
    for (const house of household.houses) {
      for (const channel of house.channels) {
        // One this build cannot read: said as the daemon says it (its fields' problem is the workspace's, above).
        if (channel.unavailable?.cause === "kind") findings.push({ ok: true, warning: true, text: `channel ${channelName(knownChannelKinds(), channel)} of workspace ${house.name}: ${unavailableWords(channel)}` });
        if (channel.unavailable) continue;
        const platform = platformOf(knownChannelKinds(), channel.kind);
        if ((channel.kind !== "telegram-private" && channel.kind !== "telegram-dm") || !platform || house.people.owners.some((owner) => sameOwner(owner, { platform, id: channel.chat }))) continue;
        const text = `channel ${channelName(knownChannelKinds(), channel)} of workspace ${house.name}: its chat ${channel.chat} is not among the owners, so its person is a guest there (\`house owner add ${house.name} ${platform} ${channel.chat}\` if they are yours)`;
        findings.push({ ok: true, warning: true, text });
      }
    }
    // A shared folder that overlaps Household's own (`protectedFolderList`) or reaches msb's files (`msbIsolation`):
    // its bots stay off.
    const folders = protectedFolderList(paths, microsandbox.env);
    const isolation = standaloneMsbIsolation(paths, microsandbox.env, microsandbox);
    for (const house of household.houses) for (const volume of house.volumes ?? []) {
      const folder = await overlapOf(volume.path, folders);
      const msb = folder ? undefined : isolation.overlap([volume.path]);
      const why = folder ? `overlaps ${folder.what} (${folder.path})` : msb && `reaches microsandbox's files (${msb})`;
      if (why) findings.push({ ok: false, text: `workspace ${house.name}: volume ${volume.name} (${volume.path}) ${why}: its bots (${volume.bots.join(", ") || "none"}) are not started; stop sharing that folder` });
    }
    for (const { key, kind, pets: users } of keyUsers(pets)) findings.push({ ok: true, text: `key ${key} (${kind}): bots ${users.join(", ")}` });
    findings.push(...await messengers.checkBots(household.houses));
  } catch (error) {
    findings.push({ ok: false, text: `config: ${(error as Error).message}` });
  }

  // A backup or restore running, or what one left: read here too.
  findings.push(...backupFindings(paths.stateDir, Date.now(), undefined, systemTmp).map(({ ok, text }): Finding => (ok ? { ok, warning: true, text } : { ok, text })));
  // Parked data a restore set aside: read here, so it is said whether the daemon runs or not.
  // One that cannot be read fails: an export refuses then.
  findings.push(...parkedFindings(paths.stateDir).map(({ text, unreadable }): Finding => (unreadable ? { ok: false, text } : { ok: true, warning: true, text })));
  try {
    const status = await callControl<StatusReport>(paths.socket, "/status");
    findings.push(
      status
        ? { ok: true, text: `daemon: ${status.state}, ${status.pets.length} ${status.pets.length === 1 ? "bot" : "bots"}` }
        : { ok: true, text: "daemon: not running; start it with `house start`" },
    );
    if (status) {
      const paused = heldFindings(status);
      // The daemon's word on a workspace it paused replaces the config check's on it. A bot two workspaces' channels
      // give is the problem of the one the daemon paused for it (the one not running it), not the later one in the file.
      const held = new Set((status.workspacesHeld ?? []).map(({ house }) => house));
      for (const [house, lines] of cannot) {
        const at = findings.findIndex((finding) => finding.text.startsWith(configCannotApply(house)));
        if (at < 0) continue;
        const left = lines.filter(({ instead }) => instead === undefined || !held.has(instead));
        if (held.has(house) || !left.length) findings.splice(at, 1);
        else findings[at] = { ok: false, text: cannotApply(house, left.map(({ reason }) => reason)) };
      }
      // So does its word on a bot it runs on its last working settings: the config check, which knows no last working
      // model, finds it unavailable; the daemon's warning (below) is what holds.
      for (const { house, pet } of status.onLast ?? []) {
        const at = findings.findIndex((finding) => finding.text.startsWith(unavailableBot(house, pet)));
        if (at >= 0) findings.splice(at, 1);
      }
      // A sign-in key with no token on this Household: its line is no ✓ (its bots run, and get no answers).
      for (const { key } of status.signedOut ?? []) {
        const at = findings.findIndex((finding) => finding.ok && finding.text.startsWith(`key ${key} (`));
        if (at >= 0) findings.splice(at, 1);
      }
      findings.push(...vmFindings(status), ...placementFindings(status, findings), ...degradedFindings(status), ...signedOutFindings(status), ...pluginFindings(status), ...paused);
      if (status.strayErrors) findings.push({ ok: true, warning: true, text: strayErrorsLine(status.strayErrors) });
    }
  } catch (error) {
    findings.push({ ok: false, text: `daemon: does not answer properly (${(error as Error).message})` });
  }
  return findings;
}

/**
 * Where msb keeps its state when its config moved it from the defaults (bots can never get those folders, and the
 * admin measures the disks there); nothing when it did not. msb's config that cannot be read is a failure: msb refuses
 * to run on it.
 */
export function microsandboxStorage(env: Record<string, string | undefined> = process.env, options: MicrosandboxPathOptions = {}): Finding[] {
  try {
    const moved = relocatedMicrosandboxPaths(microsandboxPaths(env, options), defaultMicrosandboxPaths(env, options));
    return moved.length ? [{ ok: true, text: `microsandbox storage, moved by its config: ${moved.map(([name, path]) => `${name} ${path}`).join(", ")}` }] : [];
  } catch (error) {
    return [{ ok: false, text: `microsandbox storage: ${(error as Error).message}` }];
  }
}

/**
 * What the daemon keeps that the config no longer has: a bot's VM stopped and kept since it left the config (by hand),
 * a deletion not carried out yet or skipped, and records of what to delete it cannot read. Warnings: the owner decides.
 * Failures: microsandbox's storage moved, and data the database's migration left as it was.
 */
export function vmFindings(status: Pick<StatusReport, "kept" | "deletionRecords" | "storageMoved" | "homeLeftovers" | "unresolvedHomes" | "dataProblems" | "unreadableAgents" | "approvals">): Finding[] {
  const records = status.deletionRecords;
  return [
    // microsandbox's storage moved since the daemon started: no VM is made or changed until it is restarted.
    ...(status.storageMoved ? [{ ok: false, text: status.storageMoved }] : []),
    // Data the database's migration left as it was: newer than this Household knows, or its upgrade failed.
    ...(status.dataProblems ?? []).map((problem): Finding => ({ ok: false, text: `data: ${problem}` })),
    ...(status.kept ?? []).map((vm): Finding => ({ ok: true, warning: true, text: keptVmLine(vm) })),
    ...(status.homeLeftovers ?? []).map((left): Finding => ({ ok: true, warning: true, text: leftoverHomeLine(left) })),
    ...(status.unresolvedHomes ?? []).map((home): Finding => ({ ok: true, warning: true, text: unresolvedHomeLine(home) })),
    ...(records?.broken ? [{ ok: false, text: "the records of what to delete cannot be read: nothing is deleted, and no bot can be removed, until they are restored from a backup (house export keeps them)" }] : []),
    ...(records && !records.broken && records.entries ? [{ ok: true, warning: true as const, text: `${records.entries} record(s) of what to delete cannot be read: kept as they are; nothing is deleted for them` }] : []),
    // Sideworkers' and scout runs' records from before the agents' records that could not move (core's first migration).
    ...(status.unreadableAgents ? [{ ok: true, warning: true as const, text: unreadableAgentsLine(status.unreadableAgents) }] : []),
    // Approval records that cannot be read: never carried out.
    ...(status.approvals?.unreadable ? [{ ok: true, warning: true as const, text: unreadableApprovalsLine(status.approvals.unreadable) }] : []),
  ];
}

/**
 * What the running daemon says of the connectors and sources of bots' tools not working now: each failed on its own,
 * the others carry on; a reload that finds it working again clears it.
 */
/** The plugins not working: failed (a problem) or degraded (a warning), each with why (`StatusReport.plugins`). */
export const pluginFindings = (status: Pick<StatusReport, "plugins">): Finding[] =>
  (status.plugins ?? []).filter((plugin) => plugin.state === "failed" || plugin.state === "degraded").map((plugin): Finding => (plugin.state === "failed" ? { ok: false, text: pluginLine(plugin) } : { ok: true, warning: true, text: pluginLine(plugin) }));

export function degradedFindings(status: Pick<StatusReport, "degraded">): Finding[] {
  return (status.degraded ?? []).map((trouble): Finding => ({ ok: false, text: `${troubleLine(trouble)} (the daemon's log says what failed; house reload tries again)` }));
}

/** What the running daemon says of the sign-in keys its bots run on with no token: a failure each. */
export const signedOutFindings = (status: Pick<StatusReport, "signedOut">): Finding[] =>
  (status.signedOut ?? []).map((key): Finding => ({ ok: false, text: signedOutLine(key) }));

/**
 * What the running daemon says of the bots that do not run as configured, besides those the config check named: one
 * unavailable for what only the daemon knows (a sign-in with no token, its bot unavailable) fails; one on its last
 * working settings is a warning.
 */
export function placementFindings(status: Pick<StatusReport, "unavailable" | "onLast">, named: readonly Finding[] = []): Finding[] {
  const said = (house: string, pet: string) => named.some((finding) => finding.text.startsWith(`bot ${house}/${pet}: `));
  return [
    // A workspace's agents unavailable for their workspace: said once, for the workspace (`heldFindings`).
    ...(status.unavailable ?? []).filter(({ house, pet, needs }) => needs !== "workspace" && !said(house, pet)).map(({ house, pet, needs, reason }): Finding => ({ ok: false, text: `bot ${house}/${pet}: unavailable, needs its ${needs}: ${reason} (stopped, everything of it kept, until this is fixed)` })),
    ...(status.onLast ?? []).map(({ house, pet, needs, reason }): Finding => ({ ok: true, warning: true, text: `bot ${house}/${pet}: runs on its last working settings: its ${needs} as configured is wrong: ${reason}` })),
  ];
}

/** How the config check starts its line on a bot that cannot run as configured. */
const unavailableBot = (house: string, pet: string) => `bot ${house}/${pet}: unavailable, needs its `;

/** How the config check starts its line on a workspace whose config cannot apply. */
const configCannotApply = (house: string) => `workspace ${house}: its config cannot apply: `;
/** A workspace whose config cannot apply, and why, as doctor says it. */
const cannotApply = (house: string, reasons: string[]) => `${configCannotApply(house)}${reasons.join("; ")} (Household pauses it until this is fixed: its bots wait)`;

/** What the running daemon says of each workspace it paused (its config cannot apply), and why. */
export const heldFindings = (status: Pick<StatusReport, "workspacesHeld">): Finding[] =>
  (status.workspacesHeld ?? []).map(({ house, reason }): Finding => ({ ok: false, text: `workspace ${house} ${pausedWords(reason)}` }));

/** The keys the pets run on, each with its pets. */
function keyUsers(pets: PlacedPet[]): { key: string; kind: string; pets: string[] }[] {
  const users = new Map<string, { kind: string; pets: string[] }>();
  for (const { house, pet, key, keyUse } of pets) {
    const entry = users.get(key) ?? users.set(key, { kind: keyUse.kind, pets: [] }).get(key)!;
    entry.pets.push(`${house}/${pet}`);
  }
  return [...users].map(([key, entry]) => ({ key, ...entry }));
}
