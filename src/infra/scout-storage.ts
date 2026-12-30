import { mkdir, rm, lstat } from "node:fs/promises";
import { mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { assertName, assertPetName, NAME_PATTERN } from "../core/names";
import { SCOUT_VALUE_NAME } from "../core/scouts";

/**
 * Host-private material for scout runs: each run's home, and nothing else. A run starts from an empty home, is given no
 * skill of the workspace's, and its folder is deleted when it ends. Values never touch the host's disk (amendment 7):
 * they go into the VM's memory through its exec (`scoutValueCommand`).
 */
/** Where scout runs keep their homes: one folder per run, bot-writable inside. */
export const scoutRunsRoot = (stateDir: string) => join(stateDir, "scout-runs");

/** Where a run's values are inside its VM: a memory-backed folder only its agent's user reads. */
export const GUEST_SCOUT_VALUES = "/run/household/secrets";

/**
 * What root runs to put one value into a run's VM (`scoutValueCommand`; its arguments: the folder, the agent's user and
 * group ids, the value's name; the value on stdin): makes the folder, mounting a tmpfs there unless it is one already
 * (as under a tmpfs `/run`), then reads nothing unless the folder is a tmpfs now, by a filesystem query that succeeded
 * and says exactly `tmpfs` (one that fails stops it: it fails closed), owned by that user with mode 0700; writes the value to a file there with mode 0600,
 * replacing one of that name.
 */
export const SCOUT_VALUE_ROOT = String.raw`set -eu
dir="$1"; u="$2"; g="$3"; name="$4"
mkdir -p "$dir"
fs=$(stat -f -c %T "$dir") || { echo "household: what $dir is on can't be told: nothing written" >&2; exit 1; }
if [ "$fs" != tmpfs ]; then
  mount -t tmpfs -o size=1m,mode=0700 household-secrets "$dir"
  fs=$(stat -f -c %T "$dir") || { echo "household: what $dir is on can't be told: nothing written" >&2; exit 1; }
fi
if [ "$fs" != tmpfs ]; then echo "household: $dir is not memory-backed: nothing written" >&2; exit 1; fi
chown "$u:$g" "$dir"; chmod 0700 "$dir"
rm -f "$dir/.$name.part"
(umask 077; cat > "$dir/.$name.part")
chown "$u:$g" "$dir/.$name.part"; chmod 0600 "$dir/.$name.part"
mv -f "$dir/.$name.part" "$dir/$name"`;

/**
 * The command that puts one value into a run's VM (amendment 7), the value on its stdin, never among its arguments: as
 * the agent's user it learns its own ids, then runs `SCOUT_VALUE_ROOT` as root.
 */
export function scoutValueCommand(name: string): string[] {
  if (!SCOUT_VALUE_NAME.test(name)) throw new Error("Invalid scout value name");
  const user = `set -eu\nexec sudo -n sh -c '${SCOUT_VALUE_ROOT.replaceAll("'", "'\\''")}' household "$1" "$(id -u)" "$(id -g)" "$2"`;
  return ["sh", "-c", user, "household", GUEST_SCOUT_VALUES, name];
}

/**
 * What runs in a scout's VM before its agent: only the `/work` link to its home's `work` (where its agent starts), until
 * the standard scout image carries it (P1.3). Nothing installs at start any more.
 */
export const SCOUT_SETUP = `set -e\nln -sfn "$HOME/work" /work 2>/dev/null || sudo -n ln -sfn "$HOME/work" /work\n`;

export class ScoutStorage {
  constructor(readonly stateDir: string) { mkdirSync(stateDir,{recursive:true,mode:0o700}); this.stateDir = realpathSync(stateDir); }
  runPath(house: string, id: string) { assertName("house",house); assertPetName(id); return join(scoutRunsRoot(this.stateDir),house,id); }
  async deleteRun(house: string, id: string) { await rm(this.runPath(house,id), {recursive:true,force:true}); }
  /** One run's home: new and empty (with `work/out`, where its files for the owner go). Never a previous run's tree. */
  async prepare(house: string, id: string): Promise<{ homePath: string }> {
    const root = this.runPath(house,id), homePath = join(root,"home");
    // Each identity is single-use. Never merge into a previous guest-controlled tree.
    await mkdir(root,{recursive:true,mode:0o700});
    if (await lstat(homePath).catch(() => undefined)) throw new Error("Scout run home already exists");
    await mkdir(join(homePath,"work","out"),{recursive:true,mode:0o700});
    return { homePath };
  }
}

/**
 * How many skills folders earlier releases' capabilities left per workspace (`capability-skills/<workspace>/<capability>`):
 * inert since v0.29, left in place, counted for the "Old scouts" list. Only folders whose names are a workspace's and a
 * capability's name pattern count; nothing in them is read.
 */
export function legacySkillFolders(stateDir: string): Map<string, number> {
  const root = join(stateDir, "capability-skills"), counts = new Map<string, number>();
  const names = (dir: string) => { try { return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && NAME_PATTERN.test(entry.name)).map((entry) => entry.name); } catch { return []; } };
  for (const house of names(root)) { const count = names(join(root, house)).length; if (count) counts.set(house, count); }
  return counts;
}
