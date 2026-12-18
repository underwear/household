import type { Exec } from "../core/agent";
import { HouseholdError } from "../core/errors";

/** Where a sideworker works when its directory is in a git repository: its own worktree, on its own branch. */
export interface SideworkerWorktree {
  /** The worker's directory: the same place in the worktree as the one asked for in the repository. */
  cwd: string;
  branch: string;
  /** The commit the worker starts from (short): the parent's HEAD, or where its branch was left when the name is used again. */
  base: string;
}

/** The last line the script prints when the worktree is there. */
const DONE = "household-worktree";
/** What the script prints for a directory outside any git repository. */
const NOT_GIT_MARK = "household-not-git";
/** What the script prints for a repository without a commit to start from. */
const NO_COMMIT_MARK = "household-no-commit";

/**
 * Makes the worktree, run in the parent's VM as its user (`$1` the directory asked for, `$2` the worker's name):
 * git runs there, never on the host, so the repository's hooks and filters only ever run inside a VM. The worktree
 * goes under the repository's `.worktrees/` (kept out of `git status` through `info/exclude`) on `sideworker/<name>`
 * from HEAD; a name used before takes up its worktree, or its branch, where the earlier worker left them. Prints
 * git's own words when it fails: those never reach a bot (a repository's hooks and remotes can put anything there,
 * a token-bearing URL too), only Household's words for the failures it knows, or a ref to them in the log.
 */
export const WORKTREE_SCRIPT = String.raw`
set -eu
exec 2>&1
cwd=$1 name=$2
top=$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null) || { echo ${NOT_GIT_MARK}; exit 3; }
prefix=$(git -C "$cwd" rev-parse --show-prefix)
if ! git -C "$top" rev-parse --verify --quiet HEAD >/dev/null; then echo ${NO_COMMIT_MARK}; exit 4; fi
common=$(git -C "$top" rev-parse --path-format=absolute --git-common-dir)
mkdir -p "$common/info"
grep -qxF '/.worktrees/' "$common/info/exclude" 2>/dev/null || printf '/.worktrees/\n' >> "$common/info/exclude"
# A name used before: its worktree is taken up again as it was left, or its branch checked out anew.
if [ -e "$top/.worktrees/$name/.git" ] && [ "$(git -C "$top/.worktrees/$name" rev-parse --abbrev-ref HEAD 2>/dev/null)" = "sideworker/$name" ]; then :
elif git -C "$top" rev-parse --verify --quiet "refs/heads/sideworker/$name" >/dev/null; then
  # -f: only this path's own entry may be left from a folder deleted by hand; other worktrees are never touched.
  git -C "$top" worktree add --quiet -f "$top/.worktrees/$name" "sideworker/$name"
else git -C "$top" worktree add --quiet -b "sideworker/$name" "$top/.worktrees/$name" HEAD
fi
# Git does not track empty directories; an existing untracked cwd still needs a place in the new checkout.
mkdir -p "$top/.worktrees/$name/$prefix"
dir=$(cd "$top/.worktrees/$name/$prefix" && pwd)
printf '${DONE}\t%s\t%s\n' "$dir" "$(git -C "$top/.worktrees/$name" rev-parse --short HEAD)"
`;

/**
 * Gives a sideworker its own worktree of the repository `cwd` is in, through the parent's VM (`exec`): undefined
 * when `cwd` is in no repository (it then works in the shared directory), a `HouseholdError` in Household's words
 * when the worktree could not be made. Git's own output goes only to `report` (the owner's log), which returns
 * the ref the error cites.
 */
export async function makeWorktree(exec: Exec, cwd: string, name: string, report?: (output: string) => string): Promise<SideworkerWorktree | undefined> {
  const { ok, output } = await exec(["bash", "-c", WORKTREE_SCRIPT, "worktree", cwd, name]);
  const done = output.trim().split("\n").at(-1)?.split("\t");
  if (ok && done?.[0] === DONE && done[1] && done[2]) return { cwd: done[1], branch: `sideworker/${name}`, base: done[2] };
  if (!ok && output.trim() === NOT_GIT_MARK) return undefined;
  const failed = "Could not make a git worktree for the sideworker", instead = "pass worktree: false to work in the shared directory instead";
  if (output.trim().split("\n").at(-1) === NO_COMMIT_MARK) throw new HouseholdError(`${failed}: the repository has no commit yet. Commit once, or ${instead}.`);
  if (/is already (checked out|used by worktree)/.test(output)) throw new HouseholdError(`${failed}: its branch sideworker/${name} is checked out in another worktree. Choose another name, or ${instead}.`);
  if (/already exists/.test(output)) throw new HouseholdError(`${failed}: .worktrees/${name} already exists in the repository and is not its worktree. Choose another name, or ${instead}.`);
  const ref = report?.(output.trim() || "git failed without output");
  throw new HouseholdError(`${failed}${ref ? ` (git's output is in Household's log, ref ${ref})` : ""}: ${instead}.`);
}
