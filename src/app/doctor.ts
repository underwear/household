import { MICROSANDBOX_VERSION } from "../infra/microsandbox-runtime";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { isHouseFeature } from "../core/house-features";
import { outboundOverridesLine } from "../core/outbound";
import { parseManifestText, PLUGIN_ID, pluginSection, sectionWarning } from "../core/plugin-manifest";
import { readPluginManifest } from "../infra/plugin-sources";
import { bundledManifest, bundledPlugins, type BundledPlugin } from "./plugins";
import { channelName, channelProblemLine } from "../core/channels";
import type { Household } from "../core/household";
import { ConfigStore } from "../infra/config-store";
import { callControl } from "../infra/control-socket";
import type { Paths } from "../infra/paths";
import { knownAgents, placePets, reservedEnvOf, signedOutLine, type Agents, type PlacedPet } from "./agents";
import { bundledWanted, harnessImages, pluginWantedOn } from "./harness-images";
import { legacyBlocks } from "./plugin-inherited";
import type { HarnessFacts } from "../core/agent";
import { unavailableWords } from "./channels";
import { ChannelRegistry, configWarnings, messengerBots, workspaceOwnerProblems } from "./kinds";
import { readBundled, describedHarnesses, describedMessengers, offBundled, pluginDoctorFindings, type BundledRead } from "./bundled-kinds";
import { budgetProblems } from "../core/resources";
import { workspaceProblems } from "../core/workspace-problems";
import { pausedWords, unavailableLine, unavailablePrefix } from "../core/resource-state";
import type { StatusReport } from "./daemon";
import { pluginLine, pluginsDir } from "./plugin-host";
import { keptVmLine, leftoverHomeLine, unresolvedHomeLine } from "./deletions";
import { unreadableAgentsLine } from "./agent-records";
import { undeliveredApprovalsLine, unreadableApprovalsLine } from "./approval-routes";
import { troubleLine } from "./provider-health";
import { imageStatusLine, imageStatuses } from "./agent-images";
import { scoutImages as scoutImagesOf, scoutImageStatuses, scoutImageStatusLine, type ScoutImageSource } from "./scout-images";
import type { ImageSource } from "../core/image-lock";
import { parkedFindings } from "./parked";
import { backupFindings } from "./backup-guard";
import { restoreMarkerProblem } from "./migrate-restore";
import { microvmRuntime, standaloneMsbIsolation } from "./runtime-services";
import { strayErrorsLine } from "./stray-errors";
import { signinDeletionLine } from "./key-deletions";
import { overlapOf, protectedFolderList } from "../infra/volume-folders";
import { defaultMicrosandboxPaths, microsandboxPaths, relocatedMicrosandboxPaths, socketPathProblem, type MicrosandboxPathOptions } from "../infra/microsandbox-paths";
import { installedServices, type ServiceStop } from "../infra/service-units";
import { serviceWarnings } from "../core/login-service";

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
  /** Core's harnesses (`knownAgents`); the bundled plugins' come from what the config wants on (`describedHarnesses`). */
  agents?: Agents;
  /** Runs a command: its stdout, or why it failed in `stderr`. */
  run: (command: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  /** Where each agent image comes from (`imageSources`); all are built here when absent. */
  images?: (tag: string, contextDir?: string) => Promise<ImageSource>;
  /** Where each standard scout image comes from (`scoutImageSources`), listed read-only; none: not listed. */
  scoutImages?: (image: string, contextDir?: string, parentContext?: string) => Promise<ScoutImageSource>;
  /** The msb to check (`resolveMsbExecutable`, outside the shared folders) unless a test says; none: refused. */
  msb?: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  /** Where msb's config is read from: this process's environment and the platform's files unless a test says. */
  microsandbox?: MicrosandboxPathOptions & { env?: Record<string, string | undefined> };
  /** The system's temporary folder, where an earlier Household's export or import staged its working copy: looked in for one left. */
  systemTmp?: string;
  /** The bundled plugins (the registry's unless a test says): whose switches, kinds and platforms the config may name. */
  bundled?: readonly BundledPlugin[];
  /**
   * Whose user services of `house start` to check, and on what system (`installedServices`); only those that run this
   * Household (its state folder) are. None: not checked.
   */
  services?: { home: string; platform: NodeJS.Platform };
  /** Where a command is found on this process's PATH (the CLI passes `Bun.which`): the python3 doctor shows; none: not shown. */
  which?: (command: string) => string | undefined;
  /** The platform whose Unix socket limit msb's home is held to (`microsandboxSockets`; the CLI passes this one). None: not checked. */
  socketPlatform?: NodeJS.Platform;
}

/**
 * The installed services of `house start` that lack what Household's rules ask of a service (core/login-service.ts, the
 * same list `house service install` writes): one that kills it before its stop is done (its bound ladder,
 * core/stop-bounds.ts), sends its stop signal to the commands it waits for, or doesn't start it again after every exit.
 */
export function serviceStopFindings(services: readonly ServiceStop[]): Finding[] {
  return services.flatMap((service) => serviceWarnings(service).map((words): Finding => ({ ok: true, warning: true, text: `service ${service.file}: ${words}` })));
}

/**
 * The names of the plugins installed (the bundled ones as `readBundled` reads them, and the local copies in the state dir,
 * read as their manifests: no code of theirs runs), each with whether the config wants its plugin on: their workspace
 * switches (their own, by id, and those kept from before, `provides.features`), kinds and platforms. What `house doctor`,
 * with no daemon to ask, knows of a name that is none of Household's own.
 */
function installedLocal(stateDir: string, sections: Readonly<Record<string, unknown>> | undefined, skipped: ReadonlyMap<string, unknown> = new Map()): BundledRead[] {
  const out: BundledRead[] = [];
  const dir = pluginsDir(stateDir);
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    // A copy that keeps a bundled plugin of its id from starting never runs: its manifest is not even read.
    if (!PLUGIN_ID.test(name) || skipped.has(name)) continue;
    try {
      const own = (parseManifestText(readPluginManifest(join(dir, name))) as { household?: unknown }).household;
      if (!own || typeof own !== "object") continue;
      const { id, label, provides } = own as { id?: unknown; label?: unknown; provides?: { switch?: unknown; features?: unknown; channelKinds?: unknown; platforms?: unknown } };
      // One whose manifest names another id than its folder's is refused by the daemon (`checkLocal`): none of its names.
      if (typeof id !== "string" || id !== name) continue;
      const names = (value: unknown) => (Array.isArray(value) ? value.filter((each): each is string => typeof each === "string") : []);
      let wanted: boolean | undefined;
      let problem: string | undefined;
      // A section that cannot be read fails the plugin, as the daemon has it: not working, never off.
      try { wanted = pluginSection(sections && Object.hasOwn(sections, id) ? sections[id] : undefined).enabled; } catch (error) { wanted = false; problem = (error as Error).message; }
      out.push({ id, label: typeof label === "string" ? label : id, on: wanted === true, kinds: names(provides?.channelKinds), platforms: names(provides?.platforms), switches: [...(provides?.switch ? [id] : []), ...names(provides?.features)], ...(problem === undefined ? {} : { failed: true as const, problem }) });
    } catch { /* not readable: none of its names known */ }
  }
  return out;
}

const firstLine = (text: string) => text.split("\n")[0]!.trim();

/**
 * Checks what Household needs, in plain words: Docker (only to build images the release does not publish), openssl, the config (only its owner may read it: it holds
 * the keys and bot tokens; each pet has a key), each configured bot with its messenger (the only network calls), the daemon.
 */
export async function doctor({ paths, config, agents = knownAgents(), run, images = async () => ({ kind: "build" }), scoutImages, microsandbox = {}, msb = (args) => microvmRuntime(paths).invoke(args), systemTmp, bundled = bundledPlugins(), services, which = () => undefined, socketPlatform }: DoctorDeps): Promise<Finding[]> {
  const findings: Finding[] = [];
  // A migration restore not finished, before either store is read: nothing else is checked until it is (the database
  // and the config may be half one backup's).
  const marked = restoreMarkerProblem(paths.stateDir);
  if (marked) return [{ ok: false, text: `restore: ${marked}` }, { ok: true, warning: true, text: "other checks are skipped until the restore is finished or abandoned" }];
  // Each harness's image: pinned (and whether msb holds it, verified), built here, or not obtainable.
  // Every harness's image, a bundled plugin's on or off (one the config has off marked so: a config that can't be read
  // marks none, and says why below).
  const sections = await config.load().then((household) => household.plugins, () => undefined);
  // The bundled plugins an older Household's local copy of their id keeps from starting, as the daemon decides (read-only).
  const blocked = legacyBlocks(paths.database, bundled, bundledManifest);
  // What the running daemon says of its plugins, if one runs (read again below for its own lines): what works now is its
  // state, never what this read would make of the config at a start (a settings edit it refused leaves the ones it had).
  const running = await callControl<StatusReport>(paths.socket, "/status").catch(() => undefined);
  const failedThere = new Map((running?.plugins ?? []).filter((plugin) => plugin.state === "failed").map((plugin) => [plugin.id, plugin.reason]));
  const wantedOn = pluginWantedOn(sections, bundled, bundledManifest, blocked, !running);
  const harnesses = harnessImages(agents.values(), bundled, bundledManifest, (id) => (failedThere.has(id) ? "failed" : wantedOn(id)));
  const statuses = await imageStatuses(harnesses, images, (ref) => msb(["image", "inspect", ref, "--format", "json"]));
  findings.push(...statuses.filter((status) => status.source.kind !== "build").map(imageStatusLine));
  // Each harness's standard scout image (what every scout boots), read-only: a pinned one and what msb holds of it.
  let scoutsBuilt = false;
  if (scoutImages) {
    const scouts = await scoutImageStatuses(scoutImagesOf(harnesses), scoutImages, (ref) => msb(["image", "inspect", ref, "--format", "json"]));
    findings.push(...scouts.map(scoutImageStatusLine));
    scoutsBuilt = scouts.some((status) => status.source.kind === "build");
  }
  const built = statuses.filter((status) => status.source.kind === "build").map((status) => status.harness);
  if (built.length) findings.push({ ok: true, text: `images built here: this is a development checkout (${built.join(", ")})` });
  // Docker builds them here: the harness images of a checkout, or its scout images alone (one at a release tag pulls
  // its harness images, and still builds its scout images when no release pins them).
  if (built.length || scoutsBuilt) {
    const docker = await run(["docker", "info", "--format", "{{.OperatingSystem}}, Docker {{.ServerVersion}}"]);
    findings.push(
      docker.ok
        ? { ok: true, text: `docker: ${docker.stdout}` }
        : built.length
          ? { ok: false, text: `docker: not reachable (${firstLine(docker.stderr)}); start OrbStack (or Docker)` }
          // Only the scout images need it: bots run, scouts can't start until it does.
          : { ok: true, warning: true, text: `docker: not reachable (${firstLine(docker.stderr)}): no scout can start until it runs, since this checkout builds the scout images here; start OrbStack (or Docker)` },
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
  if (socketPlatform) findings.push(...microsandboxSockets(microsandbox.env, microsandbox, socketPlatform));
  const python = await run(["python3", "--version"]);
  if (running && running.python !== undefined) {
    // A running Household says which python3 it runs plugins' programs with (or that it found none): that one, never this
    // command's, whose PATH may be another.
    findings.push(running.python
      ? { ok: true, text: `python3: ready (${running.python}, as the running Household found it) (skills, instructions, inbox files and plugins' programs)` }
      : { ok: false, text: "python3: not found by the running Household: plugins' programs (Mail's mailbox checks) can't run until it is; it looks again at each run" });
  } else {
    // Household stopped, or one too old to say: this command's own probe, said as such.
    const where = which("python3");
    const said = where ? ` (this command finds ${where}${running ? "; the running Household doesn't say which one it uses" : ""})` : "";
    findings.push({ ok: python.ok, text: python.ok ? `python3: ready${said} (skills, instructions, inbox files and plugins' programs)` : "python3: required for shared skills, bots' instructions, inbox files and plugins' programs (Mail's mailbox checks)" });
  }
  const openssl = await run(["openssl", "version"]);
  findings.push(
    openssl.ok
      ? { ok: true, text: `openssl: ${firstLine(openssl.stdout)}` }
      : { ok: false, text: "openssl: not found; Household makes its certificates with it, install it" },
  );
  // Only a service of this Household: a dev run on its own state folder is told nothing of the one the machine runs.
  const ours = (stateDir: string | undefined) => resolve(stateDir ?? join(services!.home, ".local", "state", "household")) === resolve(paths.stateDir);
  if (services) findings.push(...serviceStopFindings((await installedServices(services.home, services.platform)).filter((service) => ours(service.stateDir))));

  const mode = (statSync(paths.configFile, { throwIfNoEntry: false })?.mode ?? 0) & 0o777;
  if (mode & 0o077) findings.push({ ok: false, text: `config: others can read it (mode ${mode.toString(8)}), and it holds keys and bot tokens; chmod 600 ${paths.configFile}` });
  let household: Household | undefined;
  // With no daemon to say so (its status does, below), a bundled plugin that can't start is said here, in its words.
  if (!running) for (const [id, words] of blocked) findings.push({ ok: false, text: pluginLine({ id, label: bundled.map(bundledManifest).find((manifest) => manifest?.id === id)?.label ?? id, state: "failed", reason: words }) });
  /** By workspace: why its config cannot apply, each line with the workspace a shared bot's problem would go to instead. */
  const cannot = new Map<string, { reason: string; instead?: string }[]>();
  try {
    household = await config.load();
    // The kinds and platforms the daemon would read it with: core's, and those of the bundled plugins it wants on; one
    // the running daemon has failed is not working here too, with its problem (not off: its section wants it on).
    const asThere = (read: BundledRead): BundledRead => {
      if (!failedThere.has(read.id)) return read;
      const { described: _described, ...rest } = read;
      const problem = failedThere.get(read.id) ?? read.problem;
      return { ...rest, on: false, failed: true, ...(problem === undefined ? {} : { problem }) };
    };
    // With a daemon running, its plugins' state (`asThere`), their settings not judged here; with none, this read's.
    const bundledRead = (await readBundled(household.plugins, bundled, blocked, !running)).map(asThere);
    // With no daemon to say so, a bundled plugin this read finds failed (its settings refused, say) is said, bots or none.
    if (!running) {
      for (const read of bundledRead) if (read.failed && !blocked.has(read.id)) findings.push({ ok: false, text: pluginLine({ id: read.id, label: read.label, state: "failed", ...(read.problem === undefined ? {} : { reason: read.problem }) }) });
    } else {
      // With one, settings its manifest refuses that it runs on without (an edit it kept the ones it had for): a problem
      // for its next start, said apart.
      for (const plugin of bundled) {
        const manifest = bundledManifest(plugin);
        if (!manifest || blocked.has(manifest.id) || failedThere.has(manifest.id)) continue;
        const next = bundledWanted(household.plugins && Object.hasOwn(household.plugins, manifest.id) ? household.plugins[manifest.id] : undefined, manifest);
        if (next.problem) findings.push({ ok: true, warning: true, text: `plugin ${manifest.label}: ${next.problem}: it runs on as it was, and fails at Household's next start until this is fixed` });
      }
    }
    // A local copy that keeps a bundled plugin of its id from starting never runs either: none of its names counts.
    const installed = [...bundledRead, ...installedLocal(paths.stateDir, household.plugins, blocked).map(asThere)];
    const registry = new ChannelRegistry();
    const describedHere = describedMessengers(bundledRead);
    registry.attach({ described: () => describedHere, messengers: () => new Map(), needs: (kind) => offBundled(installed, "kind", kind) });
    const kinds = registry.kinds(), platforms = registry.platforms();
    // Read again with them, as the daemon reads it: an HTTP endpoint's fields are checked too, not kept unread.
    if (describedHere.length) household = await new ConfigStore(paths.configFile, () => kinds, reservedEnvOf()).load().catch(() => household!);
    // Its bots judged as the daemon judges them: core's harnesses and the bundled plugins' on (their facts), from this read.
    const facts = describedHarnesses(bundledRead, bundled, agents);
    const { placed: pets, unavailable } = placePets(facts, household, kinds);
    const houses = household.houses.map((house) => house.name).join(", ") || "none";
    findings.push({ ok: true, text: `config: valid, workspaces: ${houses}, bots: ${pets.length}${unavailable.length ? ` (and ${unavailable.length} that cannot run)` : ""} (${paths.configFile})` });
    // A workspace whose config cannot apply holds up no other: said on its own (what the daemon did with it, below,
    // replaces this when it runs).
    const problems = workspaceProblems(household.houses, kinds, messengerBots(registry));
    for (const house of household.houses) {
      const own = [...workspaceOwnerProblems(platforms, house), ...budgetProblems(house)].map((reason) => ({ reason }));
      const found = problems.filter((problem) => problem.house === house.name).map(({ reason, shared }) => ({ reason, ...(shared ? { instead: shared.house } : {}) }));
      const lines = [...own, ...found.filter((each, index) => found.findIndex((other) => other.reason === each.reason) === index)];
      if (!lines.length) continue;
      cannot.set(house.name, lines);
      findings.push({ ok: false, text: cannotApply(house.name, lines.map(({ reason }) => reason)) });
    }
    // Each bot that cannot run as configured holds up nothing else: said on its own, with what it needs.
    for (const { house, pet, state } of unavailable) {
      findings.push({ ok: false, text: unavailableLine(house, pet, state.needs, state.reason, state.needs === "model" || state.needs === "reasoning effort") });
    }
    // What this build keeps as written and does not use (pauses nothing): said as the daemon says it.
    const features = {
      known: (name: string) => isHouseFeature(name) || installed.some((each) => each.on && each.switches.includes(name)),
      switchOf: (name: string) => offBundled(installed, "switch", name),
      platformOf: (name: string) => offBundled(installed, "platform", name),
    };
    // A platform of a local plugin on is known to the daemon (its code is not run here): no warning for its owners.
    const known = new Set([...platforms.keys(), ...installed.filter((each) => each.on).flatMap((each) => each.platforms)]);
    // A plugin's own section (`plugins.<id>`) is read by the host, as the daemon says: only the others are kept unread.
    const sections = household.pluginSections?.filter((id) => !installed.some((each) => each.id === id));
    for (const text of configWarnings(known, facts, { ...household, pluginSections: sections }, features)) findings.push({ ok: true, warning: true, text });
    // Words a plugin's own section holds that Household does not read (a typo, a newer release's): the plugin works on.
    for (const each of installed) {
      // One that can't start has its section not read: nothing said of it.
      if (blocked.has(each.id)) continue;
      const warning = sectionWarning(household.plugins && Object.hasOwn(household.plugins, each.id) ? household.plugins[each.id] : undefined);
      if (warning) findings.push({ ok: true, warning: true, text: `plugin ${each.label}: ${warning}` });
    }
    for (const house of household.houses) {
      for (const channel of house.channels) {
        // One this build cannot read: said as the daemon says it (its fields' problem is the workspace's, above). One of a
        // kind a local plugin on brings is the daemon's to read (its code is not run here).
        const local = installed.some((each) => each.on && each.kinds.includes(channel.kind));
        if ((channel.unavailable?.cause === "kind" || channel.unavailable?.cause === "plugin") && !local) findings.push({ ok: true, warning: true, text: `channel ${channelName(kinds, channel)} of workspace ${house.name}: ${unavailableWords(channel, registry.needs)}` });
      }
    }
    // What the bundled messenger plugins on say of their own channels (a static check each, wrapped: p4-design.md §4.10):
    // Telegram's private chats whose person is no owner among them.
    for (const text of pluginDoctorFindings(bundledRead, household.houses, kinds)) findings.push({ ok: true, warning: true, text });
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
      findings.push(...vmFindings(status), ...placementFindings(status, findings), ...degradedFindings(status), ...channelProblemFindings(status), ...signedOutFindings(status), ...pluginFindings(status), ...paused);
      if (status.strayErrors) findings.push({ ok: true, warning: true, text: strayErrorsLine(status.strayErrors) });
      findings.push(...outboundFindings(status), ...connectorRecordFindings(status), ...destinationFindings(status), ...sourceSecretFindings(status), ...signinDeletionFindings(status), ...orphanedSourceFindings(status), ...downgradeFindings(status), ...oldScoutsFindings(status));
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
 * msb's home, as msb would run with it (links resolved, as a daemon pins it), too deep for its VMs' sockets: msb starts
 * no VM there, and says so only when one is asked for (`socketPathProblem`).
 */
export function microsandboxSockets(env: Record<string, string | undefined> | undefined, options: MicrosandboxPathOptions, platform: NodeJS.Platform): Finding[] {
  let home: string;
  try { home = microsandboxPaths(env ?? process.env, options).home; } catch { return []; } // said by microsandboxStorage
  try { home = realpathSync(home); } catch { /* not made yet: as named */ }
  const problem = socketPathProblem(home, platform);
  return problem ? [{ ok: false, text: `microsandbox: ${problem}` }] : [];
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
    // Approvals waiting with no card up in a chat (its post failed, or hangs): decided in the admin, or its card resent.
    ...(status.approvals?.undelivered ? [{ ok: true, warning: true as const, text: `approvals: ${undeliveredApprovalsLine(status.approvals.undelivered)}` }] : []),
  ];
}

/**
 * What the running daemon says of the connectors and sources of bots' tools not working now: each failed on its own,
 * the others carry on; a reload that finds it working again clears it.
 */
/**
 * What Household's records of who uses each connection say (`StatusReport.connectorRecords`): a problem when no bot can
 * use any connector; a warning for a list it could not read, or connections waiting to be forgotten; a note for each
 * binding this start took in from an older Household.
 */
export const connectorRecordFindings = (status: Pick<StatusReport, "connectorRecords">): Finding[] => {
  const records = status.connectorRecords;
  if (!records) return [];
  return [
    ...(records.problem ? [{ ok: false, text: records.problem }] : []),
    ...records.warnings.map((text): Finding => ({ ok: true, warning: true, text })),
    ...records.notes.map((text): Finding => ({ ok: true, text })),
  ];
};

/**
 * What the running daemon found wrong with the workspace secrets plugins' credential sources keep (`StatusReport.sourceSecrets`):
 * one naming an account of another workspace, a source that is off, hosts its source does not fill. Warnings: the rest works.
 */
export const sourceSecretFindings = (status: Pick<StatusReport, "sourceSecrets">): Finding[] =>
  (status.sourceSecrets ?? []).map((text): Finding => ({ ok: true, warning: true, text }));

/** Removed keys' sign-ins still being deleted (`StatusReport.signinDeletions`): a warning each, with why. */
export const signinDeletionFindings = (status: Pick<StatusReport, "signinDeletions">): Finding[] =>
  (status.signinDeletions ?? []).map((each): Finding => ({ ok: true, warning: true, text: signinDeletionLine(each) }));

/** Accounts of credential sources in workspaces that left household.yaml by hand (`StatusReport.orphanedSourceAccounts`): a warning each. */
export const orphanedSourceFindings = (status: Pick<StatusReport, "orphanedSourceAccounts">): Finding[] =>
  (status.orphanedSourceAccounts ?? []).map((text): Finding => ({ ok: true, warning: true, text }));

/** A warning while `HOUSEHOLD_OUTBOUND_ORIGINS` sends plugins' named hosts to local test servers (`StatusReport.outboundOverrides`). */
export const outboundFindings = (status: Pick<StatusReport, "outboundOverrides">): Finding[] =>
  status.outboundOverrides?.length ? [{ ok: true, warning: true, text: outboundOverridesLine(status.outboundOverrides) }] : [];

/** Plugins off whose records an older Household would misread (`StatusReport.downgrade`): a warning each. */
/** Earlier releases' scouts left, inert (`StatusReport.oldScouts`): an info line, what is left and where to look. */
export const oldScoutsFindings = (status: Pick<StatusReport, "oldScouts">): Finding[] =>
  status.oldScouts ? [{ ok: true, text: status.oldScouts.summary }] : [];
export const downgradeFindings = (status: Pick<StatusReport, "downgrade">): Finding[] =>
  (status.downgrade ?? []).map((text): Finding => ({ ok: true, warning: true, text }));

/** The owner destinations to look at (`StatusReport.destinations`): a warning each, in status's words. */
export const destinationFindings = (status: Pick<StatusReport, "destinations">): Finding[] =>
  (status.destinations ?? []).map((text): Finding => ({ ok: true, warning: true, text }));

/** The plugins not working: failed (a problem) or degraded (a warning), each with why (`StatusReport.plugins`). */
export const pluginFindings = (status: Pick<StatusReport, "plugins">): Finding[] =>
  // A section's unread words are said from the config itself (above), not twice.
  (status.plugins ?? []).filter((plugin) => plugin.state === "failed" || plugin.state === "degraded").map(({ warning: _warning, ...plugin }): Finding => (plugin.state === "failed" ? { ok: false, text: pluginLine(plugin) } : { ok: true, warning: true, text: pluginLine(plugin) }));

export function degradedFindings(status: Pick<StatusReport, "degraded">): Finding[] {
  return (status.degraded ?? []).map((trouble): Finding => ({ ok: false, text: `${troubleLine(trouble)} (the daemon's log says what failed; house reload tries again)` }));
}

/**
 * What the running daemon says of the open channels that do not receive now: a warning each, in `house status`'s words.
 * Not a failure: some pass on their own (a reader waiting for another to let its bot go).
 */
export const channelProblemFindings = (status: Pick<StatusReport, "channelProblems">): Finding[] =>
  (status.channelProblems ?? []).map((problem): Finding => ({ ok: true, warning: true, text: channelProblemLine(problem) }));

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
    ...(status.unavailable ?? []).filter(({ house, pet, needs }) => needs !== "workspace" && !said(house, pet)).map(({ house, pet, needs, reason }): Finding => ({ ok: false, text: unavailableLine(house, pet, needs, reason) })),
    ...(status.onLast ?? []).map(({ house, pet, needs, reason }): Finding => ({ ok: true, warning: true, text: `bot ${house}/${pet}: runs on its last working settings: its ${needs} as configured is wrong: ${reason}` })),
  ];
}

/** How the config check starts its line on a bot that cannot run as configured. */
const unavailableBot = unavailablePrefix;

/** How the config check starts its line on a workspace whose config cannot apply. */
const configCannotApply = (house: string) => `workspace ${house}: its config cannot apply: `;
/** A workspace whose config cannot apply, and why, as doctor says it. */
const cannotApply = (house: string, reasons: string[]) => `${configCannotApply(house)}${reasons.join("; ")} (Household pauses it until this is fixed: its bots wait)`;

/** What the running daemon says of each workspace it paused (its config cannot apply), and why. */
export const heldFindings = (status: Pick<StatusReport, "workspacesHeld">): Finding[] =>
  (status.workspacesHeld ?? []).map(({ house, reason }): Finding => ({ ok: false, text: `workspace ${house} ${pausedWords(reason)}` }));

/** The keys the pets run on, each with its pets. */
function keyUsers(pets: PlacedPet<HarnessFacts>[]): { key: string; kind: string; pets: string[] }[] {
  const users = new Map<string, { kind: string; pets: string[] }>();
  for (const { house, pet, key, keyUse } of pets) {
    const entry = users.get(key) ?? users.set(key, { kind: keyUse.kind, pets: [] }).get(key)!;
    entry.pets.push(`${house}/${pet}`);
  }
  return [...users].map(([key, entry]) => ({ key, ...entry }));
}
