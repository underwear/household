import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HouseholdError } from "../core/errors";
import { runCommand } from "./process";
import { runPython } from "./host-python";
import remover from "./home-remove.py" with { type: "text" };

/** Where kept homes of deleted bots go, inside the homes' folder (the same file system, and protected as it is). */
export const ARCHIVED_HOMES = "archived";
/** Where a deleted bot's home waits, set aside by one rename, while it is deleted. */
export const ASIDE_HOMES = ".deleting";
/** An archive's folder under `ARCHIVED_HOMES`: `<workspace>/<bot>-<UTC time>[-n]`, nothing that leaves it. */
export const ARCHIVE_NAME = /^[a-z][a-z0-9-]{0,30}\/[a-z][a-z0-9_-]{0,40}-\d{8}T\d{6}Z(-\d{1,4})?$/;
const VOLUME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,200}$/;
/** What is set aside under `.deleting`: a deletion's id, with what of it it is (`<id>-sw-<worker>`, `<id>-again-<n>`). */
const ASIDE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,100}$/;
const SUBPATH = /^[a-z0-9_-]{1,40}(\/[a-z0-9_.-]{1,80})?$/;
/** A file an archive holds beside the bot's home (`home`) and its sideworkers' (`sideworkers/`): a plain name with an extension. */
export const ARCHIVED_FILE = /^[a-z0-9][a-z0-9_-]{0,59}\.(?:md|txt|json)$/;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const look = (path: string) => lstat(path).catch((error) => { if (missing(error)) return undefined; throw error; });
/** `2026-12-19T08:42:18.123Z` as `20261219T084218Z`. */
const stamp = (at: number) => new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
const ARCHIVE_ELSEWHERE = "its home folder is on another file system than Household's archive of homes: Household moves a home in one step and never copies one halfway; move the folder yourself";

/** What is left in `.deleting` that could not be removed (yet): by name, and why. */
export interface AsideLeft { name: string; error: string }

/**
 * A deleted bot's home, moved or deleted on the host, each move one rename so that a crash leaves it either where it
 * was or where it went, never half: kept, it moves into `<homes>/archived/<workspace>/<bot>-<time>/home` beside its
 * memory (`memory.md`); deleted, it is set aside in `<homes>/.deleting/<id>` and removed from there, descriptor by
 * descriptor (home-remove.py). Nothing is copied: a home on another file system is refused.
 */
export class HomeArchive {
  /** `mountTable`: the mount points of the host now (the `mount` command's, read before every removal). */
  constructor(private readonly homesDir: string, private readonly mountTable: () => Promise<string[]> = readMountTable) {}

  /** The host's mount points: a removal never enters a tree with one inside (a bind mount is on the same device). */
  private async mounts(): Promise<string[]> { return this.mountTable(); }

  /** The homes' folder as it really is; undefined when there is none (no bot ever had a home). */
  private async root(): Promise<string | undefined> {
    const info = await look(this.homesDir);
    if (!info) return undefined;
    if (!info.isDirectory()) throw new HouseholdError("Household's homes folder is not a plain folder");
    return realpath(this.homesDir);
  }

  /** A plain folder of Household's under the homes' folder (made, private, when it is not there). */
  private async own(root: string, ...parts: string[]): Promise<string> {
    let path = root;
    for (const part of parts) {
      path = join(path, part);
      const info = await look(path);
      if (!info) await mkdir(path, { mode: 0o700 }).catch((error) => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
      else if (!info.isDirectory()) throw new HouseholdError(`${path} is not a plain folder: Household moves nothing there`);
    }
    if (!(await look(path))?.isDirectory()) throw new HouseholdError(`${path} is not a plain folder: Household moves nothing there`);
    return path;
  }

  /** Where an agent's home is on the host, as the owner is told. */
  home(volume: string): string { return join(this.homesDir, volume); }

  /** Where an archive is on the host, as the owner is told. */
  where(archive: string): string { return join(this.homesDir, ARCHIVED_HOMES, archive); }

  /** Whether the archive is there, a plain folder (not moved or deleted since it was made). */
  async archived(archive: string): Promise<boolean> {
    if (!ARCHIVE_NAME.test(archive)) throw new Error("invalid Household archive name");
    const root = await this.root();
    return !!root && !!(await look(join(root, ARCHIVED_HOMES, archive)))?.isDirectory();
  }

  /** The agents' homes there are (`household.<house>.<name>.home`, anything under such a name), by house and name. */
  async homes(): Promise<{ house: string; name: string }[]> {
    const root = await this.root();
    if (!root) return [];
    return (await readdir(root)).flatMap((entry) => {
      const named = /^household\.([a-z][a-z0-9-]{0,30})\.([a-z][a-z0-9_-]{0,30})\.home$/.exec(entry);
      return named ? [{ house: named[1]!, name: named[2]! }] : [];
    });
  }

  /** Whether the home of `volume` is there (a folder, a link, anything under its name). */
  async exists(volume: string): Promise<boolean> {
    if (!VOLUME.test(volume)) throw new Error("invalid Household home name");
    const root = await this.root();
    return !!root && !!(await look(join(root, volume)));
  }

  /**
   * Why the homes of `volumes` (a bot's, and its sideworkers') cannot go as chosen in one rename each: not a plain
   * folder, or on another file system than where it would go, as that folder really is (the workspace's archive is made
   * to be looked at); undefined when they can, or there are none.
   */
  async refusal(house: string, volumes: readonly string[], files: "keep" | "delete"): Promise<string | undefined> {
    if (!volumes.every((volume) => VOLUME.test(volume))) throw new Error("invalid Household home name");
    const root = await this.root();
    if (!root) return undefined;
    let into: { dev: number } | undefined;
    for (const volume of volumes) {
      const home = await look(join(root, volume));
      if (!home) continue;
      if (!home.isDirectory()) return "its home folder is not a plain folder, so Household does not move it";
      try { into ??= await stat(await this.own(root, ...(files === "keep" ? [ARCHIVED_HOMES, house] : [ASIDE_HOMES]))); } catch (error) {
        if (error instanceof HouseholdError) return error.message;
        throw error;
      }
      if (home.dev !== into.dev) return files === "keep" ? ARCHIVE_ELSEWHERE : "its home folder is on another file system than Household's homes: Household cannot set it aside in one step; remove the folder yourself";
    }
    return undefined;
  }

  /** A name for a new archive of the bot's home, not taken yet (`ARCHIVE_NAME`). */
  async freeArchive(house: string, pet: string, at: number): Promise<string> {
    const root = await this.root();
    const base = `${house}/${pet}-${stamp(at)}`;
    for (let n = 1; n < 10_000; n++) {
      const name = n === 1 ? base : `${base}-${n}`;
      if (!ARCHIVE_NAME.test(name)) throw new Error("invalid Household archive name");
      if (!root || !(await look(join(root, ARCHIVED_HOMES, name)))) return name;
    }
    throw new HouseholdError(`too many archives of ${house}/${pet} at one time`);
  }

  /**
   * Writes `file` (a plain file name: `memory.md`, a plugin's export of a bot's data) into the archive (made if need be),
   * whole or not at all: a private file renamed into place.
   */
  async writeArchived(archive: string, file: string, text: string): Promise<void> {
    if (!ARCHIVE_NAME.test(archive)) throw new Error("invalid Household archive name");
    if (!ARCHIVED_FILE.test(file)) throw new Error("invalid name of a file in an archive");
    const root = await this.root() ?? (await mkdir(this.homesDir, { recursive: true, mode: 0o700 }), await realpath(this.homesDir));
    const dir = await this.own(root, ARCHIVED_HOMES, ...archive.split("/"));
    const temporary = join(dir, `.archived-${randomBytes(6).toString("hex")}.tmp`);
    try {
      await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
      await rename(temporary, join(dir, file));
    } finally { await rm(temporary, { force: true }); }
  }

  /**
   * Moves the home of `volume` into the archive, as `as` (its `home`, or `sideworkers/<name>`): once. Already there, or
   * no home: nothing (a home made under the name since is not this one).
   */
  async keep(volume: string, archive: string, as = "home"): Promise<void> {
    if (!VOLUME.test(volume) || !ARCHIVE_NAME.test(archive) || !SUBPATH.test(as)) throw new Error("invalid Household home or archive name");
    const root = await this.root();
    if (!root) return;
    const parts = as.split("/");
    const dir = await this.own(root, ARCHIVED_HOMES, ...archive.split("/"), ...parts.slice(0, -1));
    const target = join(dir, parts.at(-1)!);
    if (await look(target)) return;
    await this.move(join(root, volume), target, ARCHIVE_ELSEWHERE);
  }

  /** Sets the home of `volume` aside to be deleted (`name`: what it is set aside as), once. Already aside, or no home: nothing. */
  async setAside(volume: string, name: string): Promise<void> {
    if (!VOLUME.test(volume) || !ASIDE.test(name)) throw new Error("invalid Household home name");
    const root = await this.root();
    if (!root) return;
    const aside = await this.own(root, ASIDE_HOMES);
    if (await look(join(aside, name))) return;
    await this.move(join(root, volume), join(aside, name), "its home folder is on another file system than Household's homes: it was not deleted (remove the folder yourself)");
  }

  /** Deletes what was set aside as `name` (nothing when it is gone already). Throws when it cannot, saying why. */
  async removeAside(name: string): Promise<void> {
    if (!ASIDE.test(name)) throw new Error("invalid Household home name");
    const { left } = await this.sweepAside([name]);
    const own = left.find((each) => each.name === name || each.name.startsWith(`${name}.`));
    if (own) throw new HouseholdError(`${join(this.homesDir, ASIDE_HOMES, name)} could not be removed yet (${own.error})`);
  }

  /**
   * Deletes what was set aside as `names` (as recorded: `Deletions.asides`), and what removing those left of them; says
   * which went (`removed`) and what stays, and why (`left`): one of them that could not be removed, and anything there
   * Household did not record, which is never removed; and which are not there (`absent`: gone, never there, or not yet).
   */
  async sweepAside(names: readonly string[], options: { keep?: readonly string[]; signal?: AbortSignal } = {}): Promise<{ removed: string[]; left: AsideLeft[]; absent: string[] }> {
    const keep = options.keep ?? [];
    if (![...names, ...keep].every((name) => ASIDE.test(name))) throw new Error("invalid Household home name");
    const root = await this.root();
    if (!root || !(await look(join(root, ASIDE_HOMES)))) return { removed: [], left: [], absent: [...names] };
    return this.remover({ op: "sweep", names, keep }, options.signal);
  }

  /** Where `name` of `.deleting` is on the host, as the owner is told. */
  aside(name: string): string { return join(this.homesDir, ASIDE_HOMES, name); }

  /** `signal`: stops the helper (it is killed; what it did is resumable: the next sweep goes on from there). */
  private async remover(operation: { names: readonly string[] } & Record<string, unknown>, signal?: AbortSignal): Promise<{ removed: string[]; left: AsideLeft[]; absent: string[] }> {
    const root = await this.root();
    if (!root) return { removed: [], left: [], absent: [...operation.names] };
    const result = await runPython(["-c", remover, JSON.stringify({ ...operation, root, mounts: await this.mounts() })], { timeoutMs: 30 * 60_000, ...(signal ? { signal } : {}) });
    if (!result.ok) throw new HouseholdError("Household's homes could not be cleaned up: its cleanup program failed");
    const value = JSON.parse(result.stdout) as { removed: string[]; left: AsideLeft[]; absent: string[] } | { error: string };
    if ("error" in value) throw new HouseholdError(value.error === "unsafe"
      ? `${join(this.homesDir, ASIDE_HOMES)} is not a plain folder of Household's homes (a link, or another file system): nothing in it is removed until it is looked at`
      : `Household's deleted homes could not be cleaned up (${value.error})`);
    return value;
  }

  private async move(from: string, to: string, otherFileSystem: string): Promise<void> {
    if (!(await look(from))) return;
    try { await rename(from, to); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EXDEV") throw new HouseholdError(otherFileSystem);
      if (missing(error)) return;
      throw error;
    }
  }
}

/** The mount points `mount` lists (`<device> on <path> (…)`, or `… on <path> type <fs> (…)` on Linux). */
export async function readMountTable(): Promise<string[]> {
  const result = await runCommand(["mount"], { timeoutMs: 30_000 });
  if (!result.ok) throw new HouseholdError("the host's mounts could not be read: nothing set aside is removed until they can be");
  return parseMountTable(result.stdout);
}

export function parseMountTable(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const found = / on (.+?) (?:type \S+ )?\(/.exec(line);
    return found ? [found[1]!] : [];
  });
}
