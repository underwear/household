import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, lstatSync, type BigIntStats, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { msbCandidate } from "./release";

/**
 * Where microsandbox keeps its state, resolved the way msb itself does. msb has no command that prints these, so this
 * ports its resolution as of the pinned MICROSANDBOX_VERSION (0.7.13); a new pin must check it again against
 * https://github.com/microsandbox/microsandbox/tree/v0.7.13/sdk/rust/lib/config:
 * - mod.rs `config_path` (L723): the user config is `MSB_CONFIG_PATH`, else `config.json` in the default home;
 * - crates/utils/lib/lib.rs `resolve_home` (L169): the default home is a non-empty `MSB_HOME`, else `~/.microsandbox`;
 * - persistence.rs `ManagedConfig` (L22, L139, L189, L212): the administrator's `managed.json`
 *   (`/Library/Application Support/microsandbox/managed.json` on macOS, `/etc/microsandbox/managed.json` on Linux),
 *   `{version, overrides}`, root-owned and not group or world writable with its folder, else msb refuses to run;
 * - layers.rs `prepare_for_local_backend` (L113-L151): the layers, lowest first, are the user config, the runtime's
 *   environment (`MSB_PATH`, `MSB_LIBKRUNFW_PATH`, `MSB_AGENTD_PATH`: mod.rs `from_env_or_sdk`, L615) and the managed
 *   overrides, each winning field by field; a present `null` clears a value back to its default;
 * - runtime_paths.rs `resolve_fields` (L141): a relative path is taken from its config file's folder (from the working
 *   folder when it came from no file), with `std::path::absolute`, which drops `.` but keeps `..` (links are followed
 *   by the file system when msb uses the path, so `link/..` is the link target's parent, not the link's folder);
 * - mod.rs `home`, `sandboxes_dir`, `volumes_dir`… (L517-L560): `home`, else the default home; each folder its
 *   `paths.<name>`, else `<home>/<name>`; the database is always `<home>/db` (sdk/rust/lib/backend/local/database.rs L50).
 * These are paths as msb writes them: resolve them against the file system (`..` after a link) before comparing.
 */
export interface MicrosandboxPaths {
  home: string;
  sandboxes: string;
  volumes: string;
  snapshots: string;
  cache: string;
  logs: string;
  secrets: string;
  db: string;
}
/** The state folders msb keeps under its home unless its config puts them elsewhere (crates/utils/lib/lib.rs L31-L46). */
export const MICROSANDBOX_FOLDERS = ["sandboxes", "volumes", "snapshots", "cache", "logs", "secrets"] as const;
type Folder = typeof MICROSANDBOX_FOLDERS[number];
/** The runtime files a config or the environment can point msb at: its executable, its firmware library, its guest agent. */
const RUNTIME_FILES = ["msb", "libkrunfw", "agentd"] as const;
type RuntimeFile = typeof RUNTIME_FILES[number];

export interface MicrosandboxPathOptions {
  platform?: NodeJS.Platform;
  /** The administrator's file (the platform's own unless a test says), and whom it must belong to (root). */
  managedFile?: string | null;
  managedOwner?: number;
  userHome?: string;
  cwd?: string;
}

export const managedConfigFile = (platform: NodeJS.Platform) =>
  platform === "darwin" ? "/Library/Application Support/microsandbox/managed.json" : platform === "linux" ? "/etc/microsandbox/managed.json" : null;

/**
 * `std::path::absolute` on Unix: a relative path joined to `base`, `.` and empty components dropped, `..` kept (it is
 * the file system's to resolve, after any link before it).
 */
export function absolute(path: string, base: string): string {
  const parts = (isAbsolute(path) ? path : `${base}/${path}`).split("/").filter((part) => part !== "" && part !== ".");
  return `/${parts.join("/")}`;
}
/** `Path::parent` and `Path::join` for paths `absolute` made: by components, never collapsing `..`. */
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/") || "/";
const under = (path: string, name: string) => (path === "/" ? `/${name}` : `${path}/${name}`);

/** What one config layer sets: absent keys are not in it; `null` clears. `base` anchors its relative paths. */
type Layer = { base: string; home?: string | null; paths: Partial<Record<Folder | RuntimeFile, string | null>>; raw?: Record<string, unknown> };

function readLayer(file: string, managed: boolean, owner: number, cwd: string): Layer | undefined {
  let raw: string;
  try { raw = readFileSync(file, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`microsandbox ${managed ? "managed " : ""}config ${file} cannot be read`);
  }
  const invalid = () => new Error(`microsandbox ${managed ? "managed " : ""}config ${file} is invalid`);
  if (managed) for (const path of [file, parentOf(absolute(file, cwd))]) {
    const info = statSync(path);
    if (info.uid !== owner || info.mode & 0o022) throw new Error(`microsandbox managed config ${file} has unsafe permissions, so msb refuses to run`);
  }
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw invalid(); }
  return layerOf(value, file, managed, cwd);
}

/** A config file's content as a layer; throws where msb would refuse it. */
function layerOf(value: unknown, file: string, managed: boolean, cwd: string): Layer {
  const invalid = () => new Error(`microsandbox ${managed ? "managed " : ""}config ${file} is invalid`);
  const object = (each: unknown): each is Record<string, unknown> => typeof each === "object" && each !== null && !Array.isArray(each);
  if (!object(value) || (value.version !== undefined && value.version !== 1)) throw invalid();
  const fields = managed ? value.overrides ?? {} : value;
  if (!object(fields)) throw invalid();
  const path = (each: unknown): string | null => {
    if (each === null) return null;
    if (typeof each !== "string") throw invalid();
    return each;
  };
  const layer: Layer = { base: parentOf(absolute(file, cwd)), paths: {}, raw: value };
  if ("home" in fields) layer.home = path(fields.home);
  if (fields.paths !== undefined && fields.paths !== null) {
    if (!object(fields.paths)) throw invalid();
    for (const name of [...MICROSANDBOX_FOLDERS, ...RUNTIME_FILES]) if (name in fields.paths) layer.paths[name] = path(fields.paths[name]);
  }
  return layer;
}

/** The user's config file msb reads: `MSB_CONFIG_PATH` (as given), else `config.json` in the default home. */
const userConfigFile = (env: Record<string, string | undefined>, userHome: string, cwd: string) =>
  env.MSB_CONFIG_PATH !== undefined ? absolute(env.MSB_CONFIG_PATH, cwd) : under(absolute(env.MSB_HOME || `${userHome}/.microsandbox`, cwd), "config.json");

const withFolders = (home: string, pick: (name: Folder) => string | undefined): MicrosandboxPaths =>
  ({ home, ...Object.fromEntries(MICROSANDBOX_FOLDERS.map((name) => [name, pick(name) ?? under(home, name)])), db: under(home, "db") }) as MicrosandboxPaths;

/** The default home and folders, before any config file: what msb uses when none relocates them. */
export function defaultMicrosandboxPaths(env: Record<string, string | undefined> = process.env, { userHome = homedir(), cwd = process.cwd() }: MicrosandboxPathOptions = {}): MicrosandboxPaths {
  return withFolders(absolute(env.MSB_HOME || `${userHome}/.microsandbox`, cwd), () => undefined);
}

/** The administrator's file msb reads, if any (the platform's own unless a test says). */
const managedFileOf = (options: MicrosandboxPathOptions) => (options.managedFile === undefined ? managedConfigFile(options.platform ?? process.platform) : options.managedFile);
const readManaged = (options: MicrosandboxPathOptions) => {
  const file = managedFileOf(options);
  return file ? readLayer(file, true, options.managedOwner ?? 0, options.cwd ?? process.cwd()) : undefined;
};
/** The runtime's environment as a layer: the runtime files only (`MSB_PATH`, …). */
function environmentLayer(env: Record<string, string | undefined>, cwd: string): Layer {
  const environment: Layer = { base: cwd, paths: {} };
  for (const [name, variable] of [["msb", "MSB_PATH"], ["libkrunfw", "MSB_LIBKRUNFW_PATH"], ["agentd", "MSB_AGENTD_PATH"]] as const) {
    if (env[variable]) environment.paths[name] = env[variable];
  }
  return environment;
}
/** Every layer, highest first: the administrator's, the environment's (runtime files only), the user's. */
function layers(env: Record<string, string | undefined>, options: MicrosandboxPathOptions): Layer[] {
  const cwd = options.cwd ?? process.cwd(), userHome = options.userHome ?? homedir();
  return [readManaged(options), environmentLayer(env, cwd), readLayer(userConfigFile(env, userHome, cwd), false, 0, cwd)].filter((each): each is Layer => !!each);
}
/** The storage `all` (highest first) resolves to. */
function storageOf(all: Layer[], env: Record<string, string | undefined>, options: MicrosandboxPathOptions): MicrosandboxPaths {
  const home = winner(all, (layer) => layer.home) ?? defaultMicrosandboxPaths(env, options).home;
  return withFolders(home, (name) => winner(all, (layer) => layer.paths[name]) ?? undefined);
}

function winner(all: Layer[], pick: (layer: Layer) => string | null | undefined): string | null | undefined {
  for (const layer of all) {
    const value = pick(layer);
    if (value !== undefined) return value === null ? null : absolute(value, layer.base);
  }
  return undefined;
}

/**
 * msb's state folders as msb resolves them (see above). Throws, saying why, where msb itself would refuse its config:
 * a config file that is not an object of version 1, a path that is not a string, a managed file with unsafe
 * permissions.
 */
export function microsandboxPaths(env: Record<string, string | undefined> = process.env, options: MicrosandboxPathOptions = {}): MicrosandboxPaths {
  return storageOf(layers(env, options), env, options);
}

/** The runtime files msb is pointed at by its configs or environment (none when it uses its own): `paths.msb` etc. */
export function microsandboxRuntimeFiles(env: Record<string, string | undefined> = process.env, options: MicrosandboxPathOptions = {}): Partial<Record<RuntimeFile, string>> {
  const all = layers(env, options);
  return Object.fromEntries(RUNTIME_FILES.flatMap((name) => {
    const path = winner(all, (layer) => layer.paths[name]);
    return path ? [[name, path]] : [];
  }));
}

/** The config files msb reads: the user's (wherever `MSB_CONFIG_PATH` puts it) and the administrator's. */
export function microsandboxConfigFiles(env: Record<string, string | undefined> = process.env, options: MicrosandboxPathOptions = {}): string[] {
  const cwd = options.cwd ?? process.cwd();
  const managed = options.managedFile === undefined ? managedConfigFile(options.platform ?? process.platform) : options.managedFile;
  return [userConfigFile(env, options.userHome ?? homedir(), cwd), ...(managed ? [absolute(managed, cwd)] : [])];
}

/** The folders that differ from the defaults, by name: what a relocation moved. Empty when nothing did. */
export function relocatedMicrosandboxPaths(paths: MicrosandboxPaths, defaults: MicrosandboxPaths): [keyof MicrosandboxPaths, string][] {
  return (Object.keys(paths) as (keyof MicrosandboxPaths)[]).filter((key) => paths[key] !== defaults[key]).map((key) => [key, paths[key]]);
}

/**
 * The tag msb gives a guest mount: a virtio-fs share's tag, and a disk's virtio block serial, which the guest sees in
 * `/sys/block/<device>/serial` (sdk/rust/lib/runtime/spawn.rs `guest_mount_tag` L2169, and agentd's
 * `resolve_disk_device`, crates/agentd/lib/init.rs L856): the guest path's first 11 characters with `/` as `_`, then
 * `_` and the first 8 hex digits of its SHA-256.
 */
export function microsandboxMountTag(guestPath: string): string {
  const slug = [...guestPath.replaceAll("/", "_").replace(/^_+/, "")].slice(0, 11).join("");
  const hash = createHash("sha256").update(guestPath).digest("hex").slice(0, 8);
  return slug ? `${slug}_${hash}` : hash;
}

/** libkrunfw's file name as msb looks for it (crates/utils/lib/lib.rs `libkrunfw_filename` L179, ABI 5, version 5.6.1). */
export const libkrunfwFile = (platform: NodeJS.Platform) => (platform === "darwin" ? "libkrunfw.5.dylib" : "libkrunfw.so.5.6.1");

/**
 * Where msb finds libkrunfw for an executable when nothing names it (sdk/rust/lib/setup/runtime.rs
 * `adjacent_library` L347, used for `MSB_PATH`, which the msb CLI sets to its own executable, crates/cli/bin/main.rs
 * L273, and for `paths.msb`): beside the executable's real file, or in `../lib` from it. `realExecutable` is that real
 * file (links resolved). Its other home is `<msb home>/lib` (`runtime_in_home` L331), inside msb's home. agentd is
 * never looked for: without `paths.agentd` or `MSB_AGENTD_PATH` msb uses the one built into it (config/mod.rs L295,
 * runtime/spawn.rs L650).
 */
export function adjacentLibraries(realExecutable: string, platform: NodeJS.Platform = process.platform): string[] {
  const dir = parentOf(realExecutable), file = libkrunfwFile(platform);
  return [under(dir, file), `${dir}/../lib/${file}`];
}

/**
 * The package an executable's real file belongs to: the folder holding its `bin` (Homebrew's
 * `Cellar/microsandbox/<version>`, whose `libexec` holds the binary its `bin/msb` script runs, and libkrunfw beside it).
 * None when it is not in a `bin`, or that folder is one many packages share (`/usr`, `/usr/local`, Homebrew's prefix,
 * the user's home or a dot-folder in it, such as `~/.cargo` or `~/.local`): there only the exact files and the folder
 * holding the executable are protected.
 */
export function packageRoot(realExecutable: string, userHome: string = homedir()): string | undefined {
  const dir = parentOf(realExecutable);
  if (!dir.endsWith("/bin")) return undefined;
  const root = parentOf(dir);
  // Never a whole dot-folder of the home (`~/.cargo`, `~/.local`, …): many tools' installs share it.
  const dotFolder = root.startsWith(`${userHome}/.`) && !root.slice(userHome.length + 1).includes("/");
  return dotFolder || ["/", "/usr", "/usr/local", "/opt/homebrew", "/opt", "/home", userHome].includes(root) ? undefined : root;
}

/**
 * A file's identity: its device, inode and birth time. The inode alone is not enough: a file system may give a
 * removed folder's inode number to the next one made (ext4 does, at once), and its birth time tells them apart. Birth
 * time resolves only to the file system's clock tick (ext4: a few milliseconds), so a folder removed and made again
 * within one tick, by the owner's own scripts, can still look the same. Accepted: the fence is a safety net against
 * trusted operators' mistakes; bots cannot reach these folders.
 */
export const fileIdentity = (info: BigIntStats): string => `${info.dev}:${info.ino}:${info.birthtimeNs}`;

/** Where a path really is (links and `..` resolved over its longest existing part) and, when it is there, its identity. */
interface Place { real: string; id?: string }
function placeOf(path: string): Place {
  let existing = path, rest = "";
  for (;;) {
    try {
      const real = realpathSync.native(existing);
      const full = rest ? `${real === "/" ? "" : real}/${rest}` : real;
      if (rest) return { real: full };
      const info = statSync(real, { bigint: true });
      return { real, id: fileIdentity(info) };
    } catch {
      const parent = parentOf(existing);
      if (parent === existing) return { real: path };
      rest = rest ? `${existing.slice(parent === "/" ? 1 : parent.length + 1)}/${rest}` : existing.slice(parent === "/" ? 1 : parent.length + 1);
      existing = parent;
    }
  }
}

/** The folders msb cannot run without, held to their identity while Household runs; the others may be made again. */
export const ESSENTIAL_FOLDERS = ["home", "sandboxes", "volumes", "db"] as const;
type Essential = typeof ESSENTIAL_FOLDERS[number];
/** What pins an msb process: the home, and the frozen user config, validated at the start. */
export interface MicrosandboxPin { MSB_HOME: string; MSB_CONFIG_PATH: string }
/** Where an essential folder really is and, once it is there, its identity (`fileIdentity`). */
export type FolderIdentities = Record<Essential, { real: string; id?: string }>;
/** A running daemon's pin, with its snapshot's folder identities: what a command borrowing it holds them to. */
export interface BorrowedPin extends MicrosandboxPin {
  identities: FolderIdentities; executable: string;
  /** The folders bots can reach as the daemon sees them, and its isolation verdict. */
  reach: import("./microsandbox-isolation").MsbReach;
}

/**
 * msb's config, read once at the start into one validated snapshot that everything else comes from: the storage it
 * resolves to (and where that really is), and the frozen user config every msb process is pinned to (`msbEnv`), its
 * storage written as those real places. With every process pinned, the user's live config no longer reaches msb: a
 * change the owner makes to it stops nothing. What pinning cannot hold, the fence watches (`moved`):
 * - the administrator's managed.json, which msb applies over the environment by design: its storage must stay the
 *   snapshot's. A change to it between a check and a spawn is a trusted administrator's (the file is root-owned) and an
 *   accepted risk (contributing/architecture.md): it reaches that one process, and the next check fences everything;
 * - the identity of the essential folders (`ESSENTIAL_FOLDERS`): one there at the start that is gone or is another
 *   folder now; one absent at the start may be made once (msb makes them as it needs them), then is held to that.
 * A config that could not be read at the start gives no snapshot: no msb command runs.
 */
export class MicrosandboxStorageWatch {
  /** The storage as it really was at the start (links resolved): protected while Household runs. Null without a snapshot. */
  readonly atStart: MicrosandboxPaths | null = null;
  /** The runtime files (msb, libkrunfw, agentd) the snapshot named, if any: protected while Household runs. */
  readonly runtimeFilesAtStart: Partial<Record<RuntimeFile, string>> = {};
  /** What every msb process is given (`MicrosandboxPin`); null without a pin or a snapshot. */
  readonly msbEnv: Readonly<MicrosandboxPin> | null = null;
  private readonly env: Record<string, string | undefined>;
  private readonly options: MicrosandboxPathOptions;
  /** The user config an msb process reads: the frozen pin's (none pinned: the user's as read at the start). */
  private readonly childUser?: Layer;
  private readonly ids: Partial<Record<Essential, string>> = {};
  private readonly failure?: string;
  /**
   * `pinDir`: where to write this snapshot's frozen config (`writeMicrosandboxPin`); `pinned`: a pin made already (a
   * running daemon's), checked (`pinProblem`) and read as it is, never written, its folders held to the daemon's
   * identities (never fresh ones of its own). Neither: no pin (tests).
   */
  constructor({ env = process.env, options = {}, pinDir, pinned }: { env?: Record<string, string | undefined>; options?: MicrosandboxPathOptions; pinDir?: string; pinned?: BorrowedPin } = {}) {
    this.env = pinned ? { ...env, MSB_HOME: pinned.MSB_HOME, MSB_CONFIG_PATH: pinned.MSB_CONFIG_PATH } : env;
    this.options = options;
    const cwd = options.cwd ?? process.cwd(), userHome = options.userHome ?? homedir();
    try {
      const problem = pinned && pinProblem(pinned.MSB_CONFIG_PATH);
      if (problem) throw new Error(`the pinned config ${pinned!.MSB_CONFIG_PATH} ${problem}`);
      const managed = readManaged(options), user = readLayer(userConfigFile(this.env, userHome, cwd), false, 0, cwd);
      const all = [managed, environmentLayer(this.env, cwd), user].filter((each): each is Layer => !!each);
      const places = Object.fromEntries(Object.entries(storageOf(all, this.env, options)).map(([name, path]) => [name, placeOf(path)])) as Record<keyof MicrosandboxPaths, Place>;
      for (const name of ESSENTIAL_FOLDERS) {
        const theirs = pinned?.identities[name];
        if (theirs && (theirs.real !== places[name].real || (theirs.id && places[name].id && theirs.id !== places[name].id) || (theirs.id && !places[name].id))) {
          throw new Error(`its ${name} folder is not the daemon's (${places[name].real})`);
        }
        const id = pinned ? theirs?.id : places[name].id;
        if (id) this.ids[name] = id;
      }
      const atStart = Object.fromEntries(Object.entries(places).map(([name, place]) => [name, place.real])) as unknown as MicrosandboxPaths;
      this.runtimeFilesAtStart = Object.fromEntries(RUNTIME_FILES.flatMap((name) => { const path = winner(all, (layer) => layer.paths[name]); return path ? [[name, path]] : []; }));
      this.childUser = user;
      if (pinned) this.msbEnv = { MSB_HOME: pinned.MSB_HOME, MSB_CONFIG_PATH: pinned.MSB_CONFIG_PATH };
      else if (pinDir) {
        const frozen = frozenConfig(user, atStart);
        const file = writeMicrosandboxPin(pinDir, frozen);
        this.msbEnv = { MSB_HOME: atStart.home, MSB_CONFIG_PATH: file };
        this.childUser = layerOf(JSON.parse(frozen), file, false, cwd);
      }
      this.atStart = atStart;
    } catch (error) {
      this.atStart = null; this.msbEnv = null; this.runtimeFilesAtStart = {};
      this.failure = (error as Error).message;
    }
  }
  /**
   * The snapshot's storage and runtime files, for protection, with the runtime files an msb process would use now (the
   * managed config now over the pin and the environment: a managed override gone brings out what the pin holds);
   * null without a snapshot.
   */
  snapshot(): MicrosandboxSnapshot | null {
    if (!this.atStart) return null;
    let runtimeFilesNow: Partial<Record<RuntimeFile, string>> = {};
    try {
      const all = this.childLayers(readManaged(this.options));
      runtimeFilesNow = Object.fromEntries(RUNTIME_FILES.flatMap((name) => { const path = winner(all, (layer) => layer.paths[name]); return path ? [[name, path]] : []; }));
    } catch { /* a managed config that cannot be read fences everything (`moved`) */ }
    return { storage: this.atStart, runtimeFiles: this.runtimeFilesAtStart, runtimeFilesNow };
  }
  /** The essential folders' places and identities, as the snapshot holds them: for a command borrowing the pin. */
  identities(): FolderIdentities | null {
    if (!this.atStart) return null;
    return Object.fromEntries(ESSENTIAL_FOLDERS.map((name) => [name, { real: this.atStart![name], ...(this.ids[name] ? { id: this.ids[name] } : {}) }])) as FolderIdentities;
  }
  /** The layers an msb process reads now, highest first, `managed` being the administrator's config now. */
  private childLayers(managed: Layer | undefined): Layer[] {
    return [managed, environmentLayer(this.env, this.options.cwd ?? process.cwd()), this.childUser].filter((each): each is Layer => !!each);
  }
  /**
   * Why Household runs no msb command now; none when nothing pinning cannot hold has changed since the start. The pin
   * is checked first (`pinProblem`: without it msb would read its default config); then the storage an msb process
   * would use now (the managed config now over the pin and the environment) is resolved through the file system and
   * compared with the snapshot: each folder by where it really is, an essential one by its identity too.
   */
  moved(): string | undefined {
    if (!this.atStart) return `microsandbox's config could not be read when Household started (${this.failure ?? "unknown"}): Household runs no msb command; fix it and restart Household`;
    const problem = this.msbEnv && pinProblem(this.msbEnv.MSB_CONFIG_PATH);
    if (problem) return `microsandbox's pinned config ${this.msbEnv!.MSB_CONFIG_PATH} ${problem}: Household runs no msb command; restart Household`;
    let managed: Layer | undefined;
    try { managed = readManaged(this.options); } catch (error) {
      return `microsandbox's storage moved while Household runs (its managed config can no longer be read: ${(error as Error).message}); restart Household after stopping its bots`;
    }
    const now = storageOf(this.childLayers(managed), this.env, this.options);
    const changes: string[] = [];
    for (const name of Object.keys(this.atStart) as (keyof MicrosandboxPaths)[]) {
      const before = this.atStart[name], place = placeOf(now[name]);
      if (place.real !== before) { changes.push(`${name} ${before} → ${place.real}`); continue; }
      if (!(ESSENTIAL_FOLDERS as readonly string[]).includes(name)) continue;
      const id = this.ids[name as Essential];
      if (id && !place.id) changes.push(`${name} ${before} is gone`);
      else if (id && place.id !== id) changes.push(`${name} ${before} is another folder now`);
      else if (!id && place.id) this.ids[name as Essential] = place.id; // made since the start: its identity from now on
    }
    return changes.length ? `microsandbox's storage moved while Household runs (${changes.join(", ")}); restart Household after stopping its bots` : undefined;
  }
}

/** The snapshot's storage (real places), the runtime files it named, and those an msb process would use now. */
export interface MicrosandboxSnapshot {
  storage: MicrosandboxPaths; runtimeFiles: Partial<Record<RuntimeFile, string>>; runtimeFilesNow?: Partial<Record<RuntimeFile, string>>;
  /** The msb executable every process is started from (`resolveMsbExecutable`). */
  executable?: string;
}

/**
 * The frozen user config for a snapshot: the user's config as read then (none: empty), its paths made absolute from
 * its folder as msb would (`resolve_fields`: `paths.*`, `registries.ca_certs`, a disk-image root's `path`), and its
 * storage written as the real places the snapshot resolved (`home` and each folder), so it cannot lead elsewhere.
 */
function frozenConfig(user: Layer | undefined, real: MicrosandboxPaths): string {
  const config: Record<string, unknown> = structuredClone(user?.raw ?? {});
  const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const anchor = (holder: unknown, key: string) => {
    if (user && object(holder) && typeof holder[key] === "string") holder[key] = absolute(holder[key] as string, user.base);
  };
  if (object(config.paths)) for (const key of Object.keys(config.paths)) anchor(config.paths, key);
  anchor(config.registries, "ca_certs");
  const defaults = config.sandbox_defaults;
  if (object(defaults) && object(defaults.oci)) anchor(defaults.oci.root_disk, "path");
  config.home = real.home;
  config.paths = { ...(object(config.paths) ? config.paths : {}), ...Object.fromEntries(MICROSANDBOX_FOLDERS.map((name) => [name, real[name]])) };
  return `${JSON.stringify(config, null, 2)}\n`;
}

const PIN_FILE = /^msb-config\.([0-9a-f]{16})\.json$/;
/**
 * Writes a frozen config into `dir` under the name of its content's hash (`msb-config.<sha256 prefix>.json`, mode 600),
 * by a private temporary file renamed into place, and returns its path. Never rewritten: the same content is the same
 * file, so no process can change another's pin.
 */
export function writeMicrosandboxPin(dir: string, content: string): string {
  const file = join(dir, `msb-config.${createHash("sha256").update(content).digest("hex").slice(0, 16)}.json`);
  if (lstatSync(file, { throwIfNoEntry: false })) {
    const problem = pinProblem(file);
    if (problem) throw new Error(`the pin ${file} ${problem}`);
    touchPin(file);
    return file;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = join(dir, `.msb-config.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
  return file;
}

/** A pin unused this long may go: every process using one refreshes its time as it runs msb (`touchPin`). */
export const PIN_STALE_MS = 7 * 24 * 60 * 60_000;
/** A pin's temporary file (a write cut off before its rename) this old may go: no write takes this long. */
export const PIN_TEMPORARY_STALE_MS = 60 * 60_000;
/** Marks a pin in use now (its time, never its content); throws when it cannot (then no msb runs on it). */
export function touchPin(file: string): void {
  const now = new Date();
  utimesSync(file, now, now);
}

/**
 * What is wrong with a pin, if anything: msb falls back to its default config without it, so only an intact one is
 * used. It must be there, a plain file (not a link), ours, private (mode 600), and its content the one its name's
 * hash says.
 */
export function pinProblem(file: string): string | undefined {
  const hash = PIN_FILE.exec(basename(file))?.[1];
  if (!hash) return "is not a pin of Household's";
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return "is missing";
  if (!info.isFile()) return "is not a plain file (a link?)";
  if (process.getuid && info.uid !== process.getuid()) return "is not this user's";
  if ((info.mode & 0o777) !== 0o600) return "is not private (mode 600)";
  if (createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16) !== hash) return "was changed";
  return undefined;
}

/**
 * Removes the pins in `dir` unused for `PIN_STALE_MS` (a daemon's start), never `keep` (the daemon's own): a command
 * running on its own pin (attach, export) keeps it fresh, so it is never taken from under it. Pins are tiny.
 */
export function removeStalePins(dir: string, keep?: string, now = Date.now()): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    const temporary = /^\.msb-config\..*\.tmp$/.test(name); // a write a crash cut off before its rename
    if (path === keep || !(temporary || PIN_FILE.test(name) || /^msb-config(\.cli)?\.json$/.test(name))) continue;
    const age = now - (lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now);
    if (age > (temporary ? PIN_TEMPORARY_STALE_MS : PIN_STALE_MS)) rmSync(path, { force: true });
  }
}

/**
 * The msb executable, resolved once to the absolute path of its real file: the one every msb process is started from
 * (never a name searched on PATH at spawn time, where a folder earlier on PATH could change what runs), and the one
 * protection keeps unshareable. Household's own (`msbCandidate`: the variable it reads, a release's) when it names a path; else the first on
 * PATH that is an executable file whose PATH folder and real file are outside every folder shared with a bot
 * (`shared`, resolved). Undefined when there is none: then no msb runs.
 */
export function resolveMsbExecutable(env: Record<string, string | undefined> = process.env, shared: readonly string[] = []): string | undefined {
  return locateMsb(env, shared)?.real;
}

/** `resolveMsbExecutable`'s pick, with the entry it was found under (a PATH folder's `msb`, often a link): both protected. */
export function locateMsb(env: Record<string, string | undefined> = process.env, shared: readonly string[] = []): { entry: string; real: string } | undefined {
  const command = msbCandidate(env);
  const candidates = isAbsolute(command) ? [command] : (env.PATH ?? "").split(":").filter((dir) => isAbsolute(dir)).map((dir) => join(dir, command));
  const inShare = (path: string) => shared.some((folder) => path === folder || path.startsWith(`${folder}/`));
  for (const candidate of candidates) {
    let real: string, folder: string;
    try {
      real = realpathSync.native(candidate);
      folder = realpathSync.native(parentOf(candidate));
      if (!statSync(real).isFile()) continue;
      accessSync(real, constants.X_OK);
    } catch { continue; }
    if (inShare(real) || inShare(folder) || inShare(candidate)) continue;
    return { entry: candidate, real };
  }
  return undefined;
}

/**
 * Why msb would start no VM with its home at `home` (the folder it runs with, `MicrosandboxPaths.home`), or undefined:
 * each VM's runtime sockets are `<home>/run/sandboxes/<24 hex>/agent.sock` and `control.sock` (v0.7.13,
 * crates/runtime/lib/client/ipc.rs `RuntimeSocketPaths::new`), and a Unix socket path must be shorter than the
 * platform's `sun_path` (104 bytes on macOS, 108 on Linux; `validate_socket_pair`). Its longer fallbacks are longer
 * still, so a home past this starts none.
 */
export function socketPathProblem(home: string, platform: NodeJS.Platform): string | undefined {
  const capacity = platform === "darwin" ? 104 : 108;
  const longest = Buffer.byteLength(join(home, "run", "sandboxes", "0".repeat(24), "control.sock"));
  if (longest < capacity) return undefined;
  return `microsandbox's folder ${home} is too deep: its VMs' socket paths would be ${longest} bytes, and this system takes fewer than ${capacity}, so msb starts no VM there; set MSB_HOME to a shorter folder (${Buffer.byteLength(home) - (longest - capacity + 1)} bytes long at most)`;
}
