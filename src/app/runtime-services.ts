import { FreezeState } from "../infra/freezes";
import { PetInstructions } from "../infra/pet-instructions";
import { HouseSkills, houseSkillsRoot } from "../infra/house-skills";
import { join } from "node:path";
import { DockerCli } from "../infra/docker-cli";
import { imageSources, type ImageSourceOptions } from "./agent-images";
import { scoutImageContext, scoutImageSources, type ScoutSourceOptions } from "./scout-images";
import { MicrosandboxRuntime } from "../infra/microsandbox-runtime";
import { PetTokenRegistry } from "../infra/pet-token-registry";
import type { Paths } from "../infra/paths";
import { probeControl } from "../infra/control-socket";
import { MicrosandboxStorageWatch, removeStalePins, resolveMsbExecutable, type BorrowedPin, type MicrosandboxPathOptions } from "../infra/microsandbox-paths";
import { effectiveMsbFiles, msbIsolation, msbShareRefusal, physicalPath, reachOf, type MsbFile, type MsbReach } from "../infra/microsandbox-isolation";
import { householdConfig } from "./kinds";
import { scoutRunsRoot } from "../infra/scout-storage";
import type { Volume } from "../core/volumes";
import type { Household } from "../core/household";
import type { PlacedPet } from "./agents";
import { instanceId, PetPlane, petMountPlan } from "./pet-plane";
import { HouseholdError } from "../core/errors";
import { z } from "zod";
import { tlsFiles } from "../infra/certificates";
import { gatewayPorts } from "../infra/gateway-ports";
import { HostNetworkPlane } from "./host-network-plane";
import { homesRoot } from "./homes";
import { Revocations } from "./revocations";


/**
 * Every host folder a bot can write to, links resolved: taken from the one builder of VM mounts (`petMountPlan`), for a
 * bot, a sideworker and a scout of every workspace with its shared folders: every home (inbox and outbox, a
 * sideworker's worktrees in it), every house's shared skills, every scout run, every shared folder. No msb executable or
 * runtime file is ever taken from one. When the config cannot be read, nobody can tell: that throws, never an empty list.
 */
export function botWritableHostPathsSync(paths: Paths, { shares = true }: { shares?: boolean } = {}): string[] {
  let household: Pick<Household, "houses"> = { houses: [] };
  if (shares) try { household = householdConfig(paths.configFile).loadSync(); } catch (error) {
    throw new HouseholdError(`can't tell which folders bots can write to: ${(error as Error).message}`);
  }
  const areas = { homes: homesRoot(paths), houseSkills: houseSkillsRoot(paths.stateDir), scoutRuns: scoutRunsRoot(paths.stateDir) };
  const sources = { builtinSkills: "/", caCert: "/" }; // read-only: not in the inventory
  const roots = new Set<string>();
  for (const house of [{ name: "any", volumes: [] as Volume[] }, ...household.houses]) {
    const volumes = (house.volumes ?? []).map(({ name, path, access }) => ({ name, path, access }));
    const scout = { homePath: join(areas.scoutRuns, house.name, "run", "home"), skillsPath: join(areas.scoutRuns, house.name, "run", "skills") };
    const roles = [
      { house: house.name, pet: "bot", volumes },
      { house: house.name, pet: "helper", volumes, sideworker: { parent: "bot", cwd: "/" } },
      { house: house.name, pet: "scout", scout: scout as NonNullable<PlacedPet["scout"]> },
    ];
    for (const placed of roles) for (const { writable } of petMountPlan(placed, "/home/agent", placed.scout?.skillsPath ?? "skills", "disk", sources)) {
      if (writable) roots.add(writable.area === "volume" ? writable.path : areas[writable.area]);
    }
  }
  return [...roots].map(physicalPath);
}

/** `botWritableHostPathsSync`, for callers that await. */
export async function botWritableHostPaths(paths: Paths): Promise<string[]> { return botWritableHostPathsSync(paths); }

/** What a command learnt of the daemon before running msb itself: none runs, or one runs (unfenced) with its pin. */
export type DaemonMicrosandbox = { running: false } | { running: true; pin: BorrowedPin };
const identity = z.object({ real: z.string().min(1), id: z.string().optional() });
const daemonAnswer = z.object({
  storageMoved: z.string().optional(),
  msbPin: z.object({ MSB_HOME: z.string().min(1), MSB_CONFIG_PATH: z.string().min(1),
    identities: z.object({ home: identity, sandboxes: identity, volumes: identity, db: identity }), executable: z.string().startsWith("/"),
    reach: z.object({ roots: z.array(z.object({ path: z.string().startsWith("/"), id: z.string().optional() })), verdict: z.string().optional() }) }).optional(),
});
/** How long a command waits for the daemon's answer before it refuses. */
export const DAEMON_ASK_MS = 5_000;

/**
 * Asks the daemon, before a command runs msb itself (attach, export), whether that is safe and with which storage.
 * No daemon only on proof: no control socket, or a connection refused. A fenced daemon refuses the command with its
 * reason; one that answers nothing usable (a timeout, an error, an answer without a result or not understood, or no
 * pin: a daemon of an older version) refuses it too. An unfenced one gives its pin: the command's msb uses the
 * daemon's validated storage, never a snapshot of its own.
 */
export async function askDaemonMicrosandbox(paths: Paths, timeoutMs = DAEMON_ASK_MS): Promise<DaemonMicrosandbox> {
  const refuse = (why: string) => new HouseholdError(`could not ask the running daemon whether microsandbox is safe to use: ${why}`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let probe: Awaited<ReturnType<typeof probeControl>>;
  try {
    probe = await Promise.race([
      probeControl(paths.socket, "/status"),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs / 1000} s`)), timeoutMs); }),
    ]);
  } catch (error) { throw refuse((error as Error).message); } finally { clearTimeout(timer); }
  if (!probe.answered) return { running: false };
  const answer = daemonAnswer.safeParse(probe.result);
  if (!answer.success) throw refuse("its answer was not understood");
  if (answer.data.storageMoved) throw new HouseholdError(answer.data.storageMoved);
  if (!answer.data.msbPin) throw refuse("it gave no microsandbox pin, so it is of an older version: restart the daemon");
  return { running: true, pin: answer.data.msbPin };
}

/**
 * The isolation predicate for a command that runs without a daemon (editing the config itself, doctor): msb's files as
 * this process finds them (no pin written), the folders bots can reach now (every area, and the folders mounted in
 * every VM there is, as msb recorded them).
 */
export function standaloneMsbIsolation(paths: Paths, env: Record<string, string | undefined> = process.env, options: MicrosandboxPathOptions = {}): MsbIsolationGuard {
  const storage = new MicrosandboxStorageWatch({ env, options });
  let executable: string | undefined;
  try { executable = resolveMsbExecutable(env, botWritableHostPathsSync(paths)); } catch { /* `check` says why */ }
  const guard = new MsbIsolationGuard(paths, () => effectiveMsbFiles({ env, options, snapshot: storage.snapshot(), ...(executable ? { executable } : {}) }));
  const runtime = new MicrosandboxRuntime({ msb: null, builder: { buildImage: async () => "", exportImage: async () => {}, cancel() {} }, homesDir: homesRoot(paths), proxyPort: 1, relayPort: 1, storage });
  guard.track(() => liveMounts(runtime));
  return guard;
}

/** The folders every Household VM there is mounts (read-only too), as msb recorded them: liveness not known, all count. */
const liveMounts = (runtime: MicrosandboxRuntime): ReachedShares => {
  const mounted = runtime.mountedShares();
  return { shares: mounted.shares.map((share) => share.path), ...(mounted.unknown ? { unknown: mounted.unknown } : {}) };
};

/** The folders bots reach through VMs, or why that is not known (a live VM's mount record cannot be read). */
export interface ReachedShares { shares: readonly string[]; unknown?: string }

/**
 * Holds msb away from the bots (`msbIsolation`), with the folders bots can actually reach worked out each time (never
 * cached: a check costs about a millisecond): every area each bot gets a part of (all homes, shared skills, scout runs:
 * a violation there stops everything) and the shared folders mounted in VMs, or about to be (`track`: a bot withheld for
 * an overlapping share mounts nothing, so its share stops nothing else). Borrowing a daemon's view (`borrowed`), its
 * folders, each held to the identity it reported, and its verdict. Where a folder is shared (`check` with it), where a VM
 * is placed (`check` with its own shares), and right before each msb process starts (`beforeLaunch`).
 */
export class MsbIsolationGuard {
  private shares: () => ReachedShares = () => ({ shares: [] });
  constructor(private readonly paths: Paths, private readonly files: () => MsbFile[], private readonly borrowed?: MsbReach) {}
  /** Where the folders mounted in VMs come from (the pet plane's: real mounts of live VMs and pending ones). */
  track(shares: () => ReachedShares): void { this.shares = shares; }
  /** The folders bots can reach now; why they cannot be told, when so. */
  private reachable(): { roots: string[]; problem?: string } {
    // What VMs mount now, read at this moment (a borrowing command's too: mounts made after the daemon reported count).
    const mounted = this.shares();
    if (mounted.unknown) return { roots: [], problem: `what bots can reach is not known: ${mounted.unknown}: Household runs no msb command until it can be read` };
    if (!this.borrowed) return { roots: [...botWritableHostPathsSync(this.paths, { shares: false }), ...mounted.shares] };
    for (const root of this.borrowed.roots) {
      const now = reachOf([root.path]).roots[0]!;
      if (now.path !== root.path || (root.id && now.id !== root.id)) return { roots: [], problem: `${root.path}, a folder bots can reach, is not the one the daemon reported: Household runs no msb command` };
    }
    return { roots: [...this.borrowed.roots.map((root) => root.path), ...mounted.shares] };
  }
  /** Why msb is not kept from the bots now, also counting `extra` (a folder about to be shared or mounted); none when it is. */
  check(extra: readonly string[] = []): string | undefined {
    const { roots, problem } = this.reachable();
    return problem ?? this.borrowed?.verdict ?? msbIsolation(this.files(), [...roots, ...extra]);
  }
  beforeLaunch(): string | undefined { return this.check(); }
  /** Why these folders alone would reach msb's files (a share whose bots are withheld for it); none when they would not. */
  overlap(folders: readonly string[]): string | undefined { return msbIsolation(this.files(), folders); }
  /** Why `folder` cannot be shared, said of that share (`msbShareRefusal`); none when it alone keeps msb from the bots. */
  shareRefusal(folder: string): string | undefined { return msbShareRefusal(this.files(), folder); }
  /** The folders bots can reach now, with identities, and the verdict: what a daemon tells the commands borrowing its pin. */
  reach(): MsbReach { return reachOf(this.reachable().roots, this.check()); }
}

/**
 * The VM runtime with msb's config validated now into one snapshot, every msb process pinned to it (a frozen config
 * named by its content in the state dir), its one msb executable resolved outside every folder bots can reach, and
 * the isolation guard before every launch (the folders mounted in every VM counted until the pet plane tracks its
 * own); or, given a running daemon's `pinned`, on the daemon's own snapshot, msb and view of what bots reach.
 * `msb`: where msb's config is read from (this process's environment and the platform's files unless a test says).
 * `outside`: for a command that starts no VM and must not write in the state dir before it has checked everything (an
 * import into it): its pin goes in that folder (the caller's to remove), and no gateway ports are chosen.
 * Images come from where a release or a checkout takes them (`imageSources`; the standard scout images from
 * `scoutImageSources`, a checkout building them from `scoutImageContext`); `sources` only says what those read (a test's
 * locks, a compiled build), never replaces them.
 */
export function microvmRuntime(paths: Paths, pinned?: BorrowedPin, msb: { env?: Record<string, string | undefined>; options?: MicrosandboxPathOptions } = {}, outside?: { pinDir: string }, freezes?: FreezeState, sources: { images?: ImageSourceOptions; scouts?: ScoutSourceOptions } = {}) {
  const env = msb.env ?? process.env, options = msb.options ?? {};
  // A VM such a command started could reach no gateway: none is ever started with these.
  const ports = outside ? { proxy: 1, relay: 1 } : gatewayPorts(paths.stateDir);
  const storage = new MicrosandboxStorageWatch(pinned ? { env, options, pinned } : { env, options, pinDir: outside?.pinDir ?? paths.stateDir });
  let reachable: string[] | Error;
  try { reachable = botWritableHostPathsSync(paths); } catch (error) { reachable = error as Error; }
  const executable = pinned?.executable ?? (reachable instanceof Error ? undefined : resolveMsbExecutable(env, reachable));
  const guard = new MsbIsolationGuard(paths, () => effectiveMsbFiles({ env, options, snapshot: storage.snapshot(), ...(executable ? { executable } : {}), ...(storage.msbEnv ? { pin: storage.msbEnv.MSB_CONFIG_PATH } : {}) }), pinned?.reach);
  const runtime = new MicrosandboxRuntime({
    msb: executable ?? null, ...(reachable instanceof Error ? { msbRefusal: `${reachable.message}: Household runs no msb command` } : {}),
    builder: new DockerCli(), images: imageSources(sources.images),
    // Every scout boots its harness's standard scout image: where it comes from, and (a checkout) its folder.
    scoutImages: { context: scoutImageContext(sources.scouts?.root, sources.scouts?.compiled), sources: scoutImageSources(sources.scouts) },
    homesDir: homesRoot(paths), proxyPort: ports.proxy, relayPort: ports.relay, storage, isolation: guard, socketPlatform: process.platform,
    ...(freezes ? { freezes } : {}),
  });
  guard.track(() => liveMounts(runtime));
  return runtime;
}

/** The pets' microVMs, the host-side egress gateway they reach through, and the plane that runs them. */
export function runtimeServices(paths: Paths) {
  const tokens = new PetTokenRegistry(join(paths.stateDir, "pet-tokens.json"));
  // One choice for the gateway's listeners, the VMs' net rules and the pets' proxy and relay URLs.
  const ports = gatewayPorts(paths.stateDir);
  // What a backup's holds freeze, as every command the runtime runs in a VM asks it.
  const freezes = new FreezeState();
  const runtime = microvmRuntime(paths, undefined, {}, undefined, freezes);
  // The daemon's start: the pins no process uses any more go (a command's next run writes its own again).
  removeStalePins(paths.stateDir, runtime.msbEnv().MSB_CONFIG_PATH);
  // Who has lost access now: the gateway checks it on every request, and the daemon (with every other point that admits
  // an agent's request) shares it.
  const revocations = new Revocations();
  const network = new HostNetworkPlane({ tlsDir: paths.tlsDir, gatewaySecretsDir: paths.gatewaySecretsDir, tokens, proxyPort: ports.proxy, relayPort: ports.relay, gate: revocations });
  const transport = {
    host: runtime.host, proxyPort: ports.proxy, relayPort: ports.relay,
    tokenFor: (pet: { house: string; pet: string }) => tokens.tokenFor(pet),
  };
  return { runtime, freezes, network, revocations, petTokens: () => tokens.values(), pets: new PetPlane(runtime, tlsFiles(paths.tlsDir).caCert, instanceId(paths.stateDir), 60_000, transport, new HouseSkills(houseSkillsRoot(paths.stateDir)), new PetInstructions(homesRoot(paths))) };
}
